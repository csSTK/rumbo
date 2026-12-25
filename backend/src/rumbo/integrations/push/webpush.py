"""VAPID Web Push sender.

pywebpush's own send path is sync (requests) or aiohttp, so only its helpers are used:
``WebPusher.encode`` (RFC 8291 aes128gcm) and py_vapid's ``Vapid.sign``. The request goes
through the SSRF-safe httpx client, which only reaches public https hosts (the AI
allow-private flag never applies here). Endpoints, keys and payloads are never logged,
only the endpoint host.

The endpoint comes from a user's browser and the delivery job sends one notification after
another, so a send has a small total time limit (name lookups included) and only the status
of the answer counts: the body is never read.
"""

import asyncio
import json
import logging
import time
from typing import Any
from urllib.parse import urlsplit

import httpx
from py_vapid import Vapid
from pywebpush import WebPusher

from rumbo.config import Settings
from rumbo.integrations.push.base import PushResult, PushSender, PushSubscription
from rumbo.integrations.url_safety import (
    Resolver,
    UnsafeUrlError,
    create_safe_client,
    validate_base_url,
)

logger = logging.getLogger(__name__)
# httpx logs "HTTP Request: POST <full url>" at INFO; the endpoint carries a secret token.
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

_TIMEOUT = 10.0  # per network step
_TOTAL_TIMEOUT = 10.0  # the whole send, name lookups included
_MAX_RESPONSE_BYTES = 4096  # the body is not read; a cap should that ever change
_TTL_SECONDS = 24 * 3600
_MAX_PAYLOAD_BYTES = 3500  # push services accept ~4 KB after encryption overhead
_VAPID_EXP_SECONDS = 12 * 3600


class WebPushSender(PushSender):
    def __init__(
        self,
        *,
        public_key: str,
        private_key: str,
        subject: str,
        client: httpx.AsyncClient | None = None,
        resolver: Resolver | None = None,
        inner: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._public_key = public_key
        self._subject = subject
        self._resolver = resolver
        self._vapid = Vapid.from_string(private_key)
        self._client = client or create_safe_client(
            allow_private=False,
            resolver=resolver,
            inner=inner,
            timeout=_TIMEOUT,
            max_response_bytes=_MAX_RESPONSE_BYTES,
            total_timeout=_TOTAL_TIMEOUT,
        )

    @property
    def public_key(self) -> str:
        return self._public_key

    async def send(
        self, subscription: PushSubscription, payload: dict[str, Any], ttl: int | None = None
    ) -> PushResult:
        host = urlsplit(subscription.endpoint).hostname or "?"
        deadline = asyncio.get_running_loop().time() + _TOTAL_TIMEOUT
        try:
            async with asyncio.timeout_at(deadline):
                await validate_base_url(
                    subscription.endpoint, allow_private=False, resolver=self._resolver
                )
        except TimeoutError:
            logger.warning("push delivery failed (host=%s, timeout)", host)
            return PushResult.FAILED
        except UnsafeUrlError:
            logger.warning("push endpoint refused (host=%s)", host)
            return PushResult.FAILED
        try:
            data = json.dumps(payload, separators=(",", ":")).encode()
            if len(data) > _MAX_PAYLOAD_BYTES:
                logger.warning("push payload too large (host=%s)", host)
                return PushResult.FAILED
            pusher = WebPusher(
                {
                    "endpoint": subscription.endpoint,
                    "keys": {"p256dh": subscription.p256dh, "auth": subscription.auth},
                }
            )
            body = pusher.encode(data)["body"]
            parts = urlsplit(subscription.endpoint)
            claims = {
                "sub": self._subject,
                "aud": f"{parts.scheme}://{parts.netloc}",
                "exp": int(time.time()) + _VAPID_EXP_SECONDS,
            }
            headers = {
                **self._vapid.sign(claims),
                "Content-Encoding": "aes128gcm",
                "Content-Type": "application/octet-stream",
                "TTL": str(_TTL_SECONDS if ttl is None else max(0, min(ttl, _TTL_SECONDS))),
            }
        except Exception as exc:  # noqa: BLE001 - pywebpush/py_vapid/http_ece raise many types
            logger.warning(
                "push request could not be built (host=%s, %s)", host, type(exc).__name__
            )
            return PushResult.FAILED
        try:
            request = self._client.build_request(
                "POST", subscription.endpoint, content=body, headers=headers
            )
            async with asyncio.timeout_at(deadline):
                response = await self._client.send(request, stream=True)
            # Closed unread: a long or dripping body must neither delay nor change the result.
            await response.aclose()
        except TimeoutError:
            logger.warning("push delivery failed (host=%s, timeout)", host)
            return PushResult.FAILED
        except UnsafeUrlError:
            logger.warning("push endpoint refused (host=%s)", host)
            return PushResult.FAILED
        except httpx.HTTPError as exc:
            logger.warning("push delivery failed (host=%s, %s)", host, type(exc).__name__)
            return PushResult.FAILED
        status = response.status_code
        if 200 <= status < 300:
            return PushResult.OK
        if status in (404, 410):
            logger.info("push subscription gone (host=%s)", host)
            return PushResult.GONE
        logger.warning("push delivery failed (host=%s, status=%s)", host, status)
        return PushResult.FAILED

    async def aclose(self) -> None:
        await self._client.aclose()


def get_push_sender(settings: Settings) -> PushSender | None:
    """The configured sender, or None when VAPID keys or subject are missing."""
    if not (settings.vapid_public_key and settings.vapid_private_key and settings.vapid_subject):
        return None
    try:
        return WebPushSender(
            public_key=settings.vapid_public_key,
            private_key=settings.vapid_private_key.get_secret_value(),
            subject=settings.vapid_subject,
        )
    except Exception as exc:  # noqa: BLE001 - py_vapid raises assorted types on a bad key
        logger.warning("RUMBO_VAPID_PRIVATE_KEY is invalid, push disabled (%s)", type(exc).__name__)
        return None
