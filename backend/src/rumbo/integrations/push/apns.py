"""Apple Push Notification service sender for iOS (HTTP/2, token-based auth).

The ES256 provider token is reused for at most 50 minutes (Apple rejects tokens older than an
hour and throttles frequent renewals). Only the fixed Apple hosts are contacted. Device tokens,
the key and the JWT are never logged: a failure names only the platform and status/reason.
"""

import base64
import json
import logging
import re
import time

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from rumbo.integrations.push.base import NativePushSender, PushResult

logger = logging.getLogger(__name__)
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
logging.getLogger("hpack").setLevel(logging.WARNING)

HOSTS = {
    "production": "https://api.push.apple.com",
    "sandbox": "https://api.sandbox.push.apple.com",
}
_TIMEOUT = 10.0
_JWT_MAX_AGE = 50 * 60
_DEVICE_TOKEN = re.compile(r"[0-9A-Fa-f]{64,200}")
_COLLAPSE_ID_MAX_BYTES = 64


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class ApnsSender(NativePushSender):
    def __init__(
        self,
        *,
        key_id: str,
        team_id: str,
        key_p8: str,
        bundle_id: str,
        environment: str = "production",
        client: httpx.AsyncClient | None = None,
    ) -> None:
        key = serialization.load_pem_private_key(key_p8.encode(), password=None)
        if not isinstance(key, ec.EllipticCurvePrivateKey):
            raise ValueError("APNs key is not an EC key")
        self._key = key
        self._key_id = key_id
        self._team_id = team_id
        self._bundle_id = bundle_id
        self._host = HOSTS[environment]
        self._client = client or httpx.AsyncClient(http2=True, timeout=_TIMEOUT)
        self._jwt: str | None = None
        self._jwt_issued = 0.0

    def _provider_token(self) -> str:
        now = time.time()
        if self._jwt and now - self._jwt_issued < _JWT_MAX_AGE:
            return self._jwt
        signing_input = ".".join(
            _b64(json.dumps(part, separators=(",", ":")).encode())
            for part in (
                {"alg": "ES256", "kid": self._key_id},
                {"iss": self._team_id, "iat": int(now)},
            )
        )
        r, s = decode_dss_signature(
            self._key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256()))
        )
        self._jwt = f"{signing_input}.{_b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"
        self._jwt_issued = now
        return self._jwt

    async def send(
        self, token: str, title: str, body: str, url: str, tag: str, ttl: int | None = None
    ) -> PushResult:
        if not _DEVICE_TOKEN.fullmatch(token):
            logger.warning("apns device token malformed, not sent")
            return PushResult.FAILED
        payload = {"aps": {"alert": {"title": title, "body": body}}, "url": url}
        expiration = {} if ttl is None else {b"apns-expiration": str(_expiration(ttl)).encode()}
        try:
            response = await self._client.post(
                f"{self._host}/3/device/{token}",
                content=json.dumps(payload, separators=(",", ":")).encode(),
                headers={
                    b"authorization": f"bearer {self._provider_token()}".encode(),
                    b"apns-topic": self._bundle_id.encode(),
                    b"apns-push-type": b"alert",
                    b"apns-collapse-id": _collapse_id(tag),
                    b"content-type": b"application/json",
                    **expiration,
                },
            )
        except Exception as exc:  # noqa: BLE001 - send never raises
            logger.warning("apns delivery failed (%s)", type(exc).__name__)
            return PushResult.FAILED
        status = response.status_code
        if 200 <= status < 300:
            return PushResult.OK
        reason = _reason(response)
        if status == 410 or reason == "Unregistered":
            logger.info("apns token gone")
            return PushResult.GONE
        if status in (401, 403):
            self._jwt = None  # a rejected provider token is signed again on the next send
        logger.warning("apns delivery failed (status=%s, reason=%s)", status, reason)
        return PushResult.FAILED

    async def aclose(self) -> None:
        await self._client.aclose()


def _reason(response: httpx.Response) -> str | None:
    try:
        reason = response.json()["reason"]
    except ValueError, KeyError, TypeError:
        return None
    # Only Apple's short reason codes (BadDeviceToken, ...) are logged, never other text.
    return reason if isinstance(reason, str) and reason.isalnum() and len(reason) <= 40 else None


def _collapse_id(tag: str) -> bytes:
    """Cut to APNs' 64-byte limit on UTF-8 bytes without splitting a character."""
    return tag.encode()[:_COLLAPSE_ID_MAX_BYTES].decode(errors="ignore").encode()


def _expiration(ttl: int) -> int:
    """apns-expiration is an absolute UNIX time; 0 means no storing at all."""
    return int(time.time()) + ttl if ttl > 0 else 0
