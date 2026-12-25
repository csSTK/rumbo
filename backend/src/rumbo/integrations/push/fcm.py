"""Firebase Cloud Messaging (HTTP v1) sender for Android.

An OAuth2 access token is minted from a service-account JWT (RS256) and cached until shortly
before it expires. Only fixed Google hosts are contacted. Device tokens, the private key, the
JWT and the access token are never logged: a failure names only the platform and the status.
"""

import base64
import json
import logging
import time
from typing import Any

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from rumbo.integrations.push.base import NativePushSender, PushResult

logger = logging.getLogger(__name__)
# httpx logs "HTTP Request: POST <full url>" at INFO.
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

TOKEN_URL = "https://oauth2.googleapis.com/token"  # noqa: S105 - a URL, not a secret
SEND_URL = "https://fcm.googleapis.com/v1/projects/{project}/messages:send"
SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
_TIMEOUT = 10.0
_JWT_LIFETIME = 3600
_REFRESH_MARGIN = 120  # renew this many seconds before the token expires


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class FcmSender(NativePushSender):
    def __init__(
        self,
        *,
        project_id: str,
        client_email: str,
        private_key_pem: str,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        key = serialization.load_pem_private_key(private_key_pem.encode(), password=None)
        if not isinstance(key, rsa.RSAPrivateKey):
            raise ValueError("service account key is not an RSA key")
        self._key = key
        self._project_id = project_id
        self._client_email = client_email
        self._client = client or httpx.AsyncClient(timeout=_TIMEOUT)
        self._access_token: str | None = None
        self._expires_at = 0.0

    def _assertion(self, now: float) -> str:
        header = {"alg": "RS256", "typ": "JWT"}
        claims = {
            "iss": self._client_email,
            "scope": SCOPE,
            "aud": TOKEN_URL,
            "iat": int(now),
            "exp": int(now) + _JWT_LIFETIME,
        }
        signing_input = ".".join(
            _b64(json.dumps(part, separators=(",", ":")).encode()) for part in (header, claims)
        )
        signature = self._key.sign(signing_input.encode(), padding.PKCS1v15(), hashes.SHA256())
        return f"{signing_input}.{_b64(signature)}"

    async def _token(self) -> str | None:
        now = time.time()
        if self._access_token and now < self._expires_at - _REFRESH_MARGIN:
            return self._access_token
        try:
            response = await self._client.post(
                TOKEN_URL,
                data={
                    "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    "assertion": self._assertion(now),
                },
            )
            if response.status_code != 200:
                logger.warning("fcm token request failed (status=%s)", response.status_code)
                return None
            data = response.json()
            token = data["access_token"]
            expires_in = float(data.get("expires_in", 3600))
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            logger.warning("fcm token request failed (%s)", type(exc).__name__)
            return None
        if not isinstance(token, str) or not token:
            logger.warning("fcm token request failed (bad response)")
            return None
        self._access_token = token
        self._expires_at = now + expires_in
        return token

    async def send(
        self, token: str, title: str, body: str, url: str, tag: str, ttl: int | None = None
    ) -> PushResult:
        try:
            access = await self._token()
            if access is None:
                return PushResult.FAILED
            android: dict[str, Any] = {"collapse_key": tag, "notification": {"tag": tag}}
            if ttl is not None:
                android["ttl"] = f"{max(0, ttl)}s"
            message = {
                "message": {
                    "token": token,
                    "notification": {"title": title, "body": body},
                    "data": {"url": url},
                    "android": android,
                }
            }
            response = await self._client.post(
                SEND_URL.format(project=self._project_id),
                json=message,
                headers={"Authorization": f"Bearer {access}"},
            )
        except Exception as exc:  # noqa: BLE001 - send never raises
            logger.warning("fcm delivery failed (%s)", type(exc).__name__)
            return PushResult.FAILED
        status = response.status_code
        if 200 <= status < 300:
            return PushResult.OK
        if status == 401:
            self._access_token = None  # a revoked token is minted again on the next send
        if status == 404 or _error_code(response) == "UNREGISTERED":
            logger.info("fcm token gone")
            return PushResult.GONE
        logger.warning("fcm delivery failed (status=%s)", status)
        return PushResult.FAILED

    async def aclose(self) -> None:
        await self._client.aclose()


def _error_code(response: httpx.Response) -> str | None:
    try:
        error = response.json()["error"]
        for detail in error.get("details", []):
            code = detail.get("errorCode")
            if isinstance(code, str):
                return code
        status = error.get("status")
        return status if isinstance(status, str) else None
    except ValueError, KeyError, TypeError, AttributeError:
        return None
