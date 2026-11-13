"""Shared HTTP and XML plumbing for the transport adapters (package-private)."""

import logging
import xml.etree.ElementTree as ET
from collections.abc import Callable
from datetime import UTC, datetime

import httpx
from defusedxml import DefusedXmlException
from defusedxml import ElementTree as SafeET

from rumbo.integrations.transport.base import (
    Provider,
    StopFetch,
    TransportFailure,
    TransportNotFound,
    TransportRateLimited,
    parse_retry_after,
)

logger = logging.getLogger(__name__)
# Defensive: httpx logs request URLs at INFO. Keys travel in headers, but stay quiet anyway.
logging.getLogger("httpx").setLevel(logging.WARNING)

TIMEOUT = httpx.Timeout(10.0)
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_PLATFORM_LEN = 16


def system_now() -> datetime:
    return datetime.now(UTC)


def make_client(transport: httpx.AsyncBaseTransport | None) -> httpx.AsyncClient:
    # Fixed official hosts: a plain client, no redirects followed.
    return httpx.AsyncClient(transport=transport, timeout=TIMEOUT, follow_redirects=False)


async def request_bytes(
    client: httpx.AsyncClient,
    provider: Provider,
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    content: bytes | None = None,
    missing_ok: bool = False,
) -> bytes | None:
    """Return the body (<= MAX_RESPONSE_BYTES); None on 404/410 when `missing_ok`.

    Every other problem raises `StopFetch` with the matching result kind. Only the host is
    ever logged, never the URL path, headers or body.
    """
    host = httpx.URL(url).host
    try:
        async with client.stream(method, url, headers=headers, content=content) as resp:
            status = resp.status_code
            if status == 429:
                raise StopFetch(
                    TransportRateLimited(
                        provider, parse_retry_after(resp.headers.get("Retry-After"))
                    )
                )
            if status in (404, 410):
                if missing_ok:
                    return None
                raise StopFetch(TransportNotFound(provider))
            if status in (401, 403):
                logger.warning("transport %s: %s rejected the credentials", provider, host)
                raise StopFetch(TransportFailure(provider, "unauthorized"))
            if status != 200:
                logger.warning("transport %s: %s answered HTTP %d", provider, host, status)
                raise StopFetch(TransportFailure(provider, "upstream_error"))
            declared = resp.headers.get("Content-Length")
            if declared is not None and declared.isdigit() and int(declared) > MAX_RESPONSE_BYTES:
                raise StopFetch(TransportFailure(provider, "response_too_large"))
            body = bytearray()
            async for chunk in resp.aiter_bytes():
                body.extend(chunk)
                if len(body) > MAX_RESPONSE_BYTES:
                    raise StopFetch(TransportFailure(provider, "response_too_large"))
            return bytes(body)
    except httpx.TimeoutException:
        raise StopFetch(TransportFailure(provider, "timeout")) from None
    except httpx.HTTPError:
        logger.warning("transport %s: request to %s failed", provider, host)
        raise StopFetch(TransportFailure(provider, "connection_error")) from None


def parse_xml(provider: Provider, data: bytes) -> ET.Element:
    """Parse untrusted XML: DTDs and entities are refused (defusedxml)."""
    try:
        return SafeET.fromstring(data, forbid_dtd=True)
    except (ET.ParseError, DefusedXmlException, ValueError):
        raise StopFetch(TransportFailure(provider, "malformed_response")) from None


def clean_platform(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    return value[:MAX_PLATFORM_LEN] or None


Clock = Callable[[], datetime]
