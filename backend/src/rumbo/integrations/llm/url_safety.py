"""SSRF protection for user-supplied LLM base URLs.

The server calls a URL the user typed, so it must be https and must not point at
private/loopback/link-local/... addresses unless the host admin set
``RUMBO_AI_ALLOW_PRIVATE_URLS``. Two layers:

* ``validate_base_url`` runs when a config is saved (fast feedback for the user).
* ``SafeAsyncTransport`` re-validates on **every** request and connects to the IP it
  just validated (the original hostname stays in ``Host`` and as TLS SNI/cert name),
  so a DNS answer that changes after saving (rebinding) or between check and connect
  cannot redirect the call. ``create_safe_client`` builds an httpx client on it that
  does not follow redirects; even if redirects are enabled, every hop is re-checked.
"""

import asyncio
import ipaddress
import re
import socket
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import urlsplit

import httpx

from rumbo.config import get_settings

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
Resolver = Callable[[str, int], Awaitable[list[str]]]

_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_ALWAYS_BLOCKED_V6 = (
    ipaddress.ip_network("::/96"),  # IPv4-compatible (deprecated)
    ipaddress.ip_network("::ffff:0:0:0/96"),  # SIIT
    ipaddress.ip_network("fec0::/10"),  # site-local (deprecated)
)
_NUMERIC_PART = re.compile(r"^(0x[0-9a-f]*|[0-9]+)$", re.IGNORECASE)


class UnsafeUrlError(ValueError):
    """The URL is not allowed as an AI provider base URL."""


def _parse_legacy_ipv4(host: str) -> ipaddress.IPv4Address | None:
    """Parse inet_aton-style IPv4 (decimal, octal, hex, 1-4 parts), else None."""
    parts = host.split(".")
    if not 1 <= len(parts) <= 4 or not all(_NUMERIC_PART.match(p) for p in parts):
        return None
    values: list[int] = []
    for part in parts:
        try:
            if part.lower().startswith("0x"):
                values.append(int(part[2:] or "0", 16))
            elif len(part) > 1 and part.startswith("0"):
                values.append(int(part, 8))
            else:
                values.append(int(part, 10))
        except ValueError:
            return None  # e.g. "09" is not valid octal
    *head, last = values
    if any(v > 255 for v in head) or last >= 256 ** (5 - len(parts)):
        return None
    number = last
    for i, v in enumerate(head):
        number |= v << (8 * (3 - i))
    return ipaddress.IPv4Address(number)


def _parse_ip(host: str) -> IPAddress | None:
    if ":" in host:
        try:
            return ipaddress.IPv6Address(host)
        except ValueError:
            return None
    return _parse_legacy_ipv4(host)


def _is_blocked(ip: IPAddress) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return _is_blocked(ip.ipv4_mapped)
        if ip.sixtofour is not None:
            return _is_blocked(ip.sixtofour)
        if any(ip in net for net in _ALWAYS_BLOCKED_V6):
            return True
        if ip in _NAT64:
            return _is_blocked(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    return ip.is_multicast or not ip.is_global


async def _system_resolver(host: str, port: int) -> list[str]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


def _split_https_url(url: str) -> tuple[str, int]:
    """Return (host, port) for a well-formed https URL, else raise UnsafeUrlError."""
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
        port = parts.port or 443
    except ValueError as exc:
        raise UnsafeUrlError("Invalid URL.") from exc
    if parts.scheme != "https":
        raise UnsafeUrlError("The URL must use https.")
    if not host or parts.username or parts.password:
        raise UnsafeUrlError("The URL must have a host and no credentials.")
    if "%" in host or any(c.isspace() for c in host):
        raise UnsafeUrlError("Invalid host.")
    return host.rstrip("."), port


async def resolve_safe_ip(
    host: str, port: int, *, allow_private: bool, resolver: Resolver | None = None
) -> str:
    """Resolve ``host`` and return one IP to connect to; reject unsafe targets.

    Every resolved address must be allowed (an attacker-controlled name could mix
    public and private records).
    """
    literal = _parse_ip(host)
    if literal is not None:
        addresses: list[IPAddress] = [literal]
    else:
        try:
            raw = await (resolver or _system_resolver)(host, port)
            addresses = [ipaddress.ip_address(a.split("%")[0]) for a in raw]
        except (OSError, ValueError) as exc:
            raise UnsafeUrlError("The host could not be resolved.") from exc
        if not addresses:
            raise UnsafeUrlError("The host could not be resolved.")
    if not allow_private and any(_is_blocked(a) for a in addresses):
        raise UnsafeUrlError("The URL points to a private or reserved address.")
    return str(addresses[0])


def _allow_private_default(allow_private: bool | None) -> bool:
    return get_settings().ai_allow_private_urls if allow_private is None else allow_private


async def validate_base_url(
    url: str, *, allow_private: bool | None = None, resolver: Resolver | None = None
) -> str:
    """Validate a provider base URL; return it normalized (no trailing slash)."""
    host, port = _split_https_url(url)
    await resolve_safe_ip(
        host, port, allow_private=_allow_private_default(allow_private), resolver=resolver
    )
    return url.strip().rstrip("/")


class SafeAsyncTransport(httpx.AsyncBaseTransport):
    """httpx transport that validates and pins the destination IP per request."""

    def __init__(
        self,
        *,
        allow_private: bool | None = None,
        resolver: Resolver | None = None,
        inner: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._allow_private = allow_private
        self._resolver = resolver
        self._inner = inner or httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        host, port = _split_https_url(str(request.url))
        ip = await resolve_safe_ip(
            host,
            port,
            allow_private=_allow_private_default(self._allow_private),
            resolver=self._resolver,
        )
        extensions = {**request.extensions, "sni_hostname": host}
        pinned = httpx.Request(
            request.method,
            request.url.copy_with(host=ip),
            headers=request.headers,  # keeps the original Host header
            stream=request.stream,
            extensions=extensions,
        )
        return await self._inner.handle_async_request(pinned)

    async def aclose(self) -> None:
        await self._inner.aclose()


def create_safe_client(
    *,
    allow_private: bool | None = None,
    resolver: Resolver | None = None,
    inner: httpx.AsyncBaseTransport | None = None,
    **kwargs: Any,
) -> httpx.AsyncClient:
    """httpx client for calling user-supplied provider URLs (no redirects, IP pinned)."""
    kwargs.setdefault("follow_redirects", False)
    kwargs.setdefault("timeout", 30.0)
    transport = SafeAsyncTransport(allow_private=allow_private, resolver=resolver, inner=inner)
    return httpx.AsyncClient(transport=transport, **kwargs)
