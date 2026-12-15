"""SSRF protection for user-supplied provider URLs (LLM base URLs, CalDAV servers, push endpoints).

The server calls a URL the user typed, so it must be https and must not point at
private/loopback/link-local/... addresses unless the host admin set
``RUMBO_AI_ALLOW_PRIVATE_URLS``. With that flag, plain http is also accepted, but only
when every resolved address is private/loopback (e.g. a local Ollama). Link-local and
cloud-metadata targets stay blocked for http and https even with the flag. Two layers:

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
_IPV4_COMPATIBLE = ipaddress.ip_network("::/96")  # deprecated
_SIIT = ipaddress.ip_network("::ffff:0:0:0/96")
_TEREDO = ipaddress.ip_network("2001::/32")
_ALWAYS_BLOCKED_V6 = (
    _IPV4_COMPATIBLE,
    _SIIT,
    ipaddress.ip_network("fec0::/10"),  # site-local (deprecated)
)
# Cloud metadata endpoints that sit inside otherwise-allowed private space (CGNAT, which
# the flag admits for Tailscale). Alibaba Cloud serves its metadata here.
_METADATA_V4 = frozenset({ipaddress.IPv4Address("100.100.100.200")})
_NUMERIC_PART = re.compile(r"^(0x[0-9a-f]*|[0-9]+)$", re.IGNORECASE)


class UnsafeUrlError(ValueError):
    """The URL is not allowed as a user-supplied provider URL (LLM, CalDAV, push)."""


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


def _embedded_ipv4(ip: ipaddress.IPv6Address) -> ipaddress.IPv4Address | None:
    """The IPv4 address in a v6 literal: mapped, 6to4, NAT64, compatible, SIIT, Teredo."""
    if ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    if ip.sixtofour is not None:
        return ip.sixtofour
    if ip in _NAT64 or ip in _IPV4_COMPATIBLE or ip in _SIIT:
        return ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
    if ip in _TEREDO:
        # Teredo stores the client IPv4 obfuscated as the bitwise NOT of the last 32 bits.
        return ipaddress.IPv4Address(~int(ip) & 0xFFFFFFFF)
    return None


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


def _is_forbidden_target(ip: IPAddress) -> bool:
    """Targets that neither http nor https reach, even with the flag.

    Link-local (169.254/16, fe80::/10) and the explicit cloud metadata addresses, also
    when wrapped in IPv4-mapped, 6to4, NAT64, IPv4-compatible, SIIT or Teredo form.
    """
    if isinstance(ip, ipaddress.IPv6Address):
        embedded = _embedded_ipv4(ip)
        if embedded is not None:
            return _is_forbidden_target(embedded)
    return ip.is_link_local or ip in _METADATA_V4


async def _system_resolver(host: str, port: int) -> list[str]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


def _split_url(url: str, *, allow_private: bool) -> tuple[str, int, bool]:
    """Return (host, port, plain_http) for a well-formed URL, else raise UnsafeUrlError.

    https is always accepted. http only when ``allow_private`` is set; the caller must
    then also require that every resolved address is private (see ``resolve_safe_ip``).
    """
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
        scheme = parts.scheme
        port = parts.port or (80 if scheme == "http" else 443)
    except ValueError as exc:
        raise UnsafeUrlError("Invalid URL.") from exc
    if scheme == "http" and allow_private:
        pass
    elif scheme != "https":
        raise UnsafeUrlError(
            "The URL must use https (http is only allowed for private targets when enabled)."
        )
    if not host or parts.username or parts.password:
        raise UnsafeUrlError("The URL must have a host and no credentials.")
    if "%" in host or any(c.isspace() for c in host):
        raise UnsafeUrlError("Invalid host.")
    return host.rstrip("."), port, scheme == "http"


async def resolve_safe_ip(
    host: str,
    port: int,
    *,
    allow_private: bool,
    resolver: Resolver | None = None,
    require_private: bool = False,
) -> str:
    """Resolve ``host`` and return one IP to connect to; reject unsafe targets.

    Every resolved address must be allowed (an attacker-controlled name could mix
    public and private records). With ``require_private`` (plain http) every address
    must be private/loopback instead, so http never reaches a public host.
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
    if allow_private and any(_is_forbidden_target(a) for a in addresses):
        # Even with the flag, link-local and cloud metadata are never reachable (http or https).
        raise UnsafeUrlError("The URL points to a link-local or cloud metadata address.")
    if require_private and not (allow_private and all(_is_blocked(a) for a in addresses)):
        raise UnsafeUrlError(
            "http is only allowed for private or loopback targets "
            "(not link-local or cloud metadata)."
        )
    return str(addresses[0])


def _allow_private_default(allow_private: bool | None) -> bool:
    return get_settings().ai_allow_private_urls if allow_private is None else allow_private


async def validate_base_url(
    url: str, *, allow_private: bool | None = None, resolver: Resolver | None = None
) -> str:
    """Validate a provider base URL; return it normalized (no trailing slash)."""
    allowed = _allow_private_default(allow_private)
    host, port, plain_http = _split_url(url, allow_private=allowed)
    await resolve_safe_ip(
        host, port, allow_private=allowed, resolver=resolver, require_private=plain_http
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
        allowed = _allow_private_default(self._allow_private)
        host, port, plain_http = _split_url(str(request.url), allow_private=allowed)
        ip = await resolve_safe_ip(
            host,
            port,
            allow_private=allowed,
            resolver=self._resolver,
            require_private=plain_http,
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
