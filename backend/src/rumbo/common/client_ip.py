"""Client IP for rate limiting, honouring X-Forwarded-For only from configured proxies."""

import ipaddress
import re
from functools import lru_cache

from fastapi import Request

from rumbo.config import Settings

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network

# Forwarded hop forms besides a bare address: `v4:port`, `[v6]`, `[v6]:port`. A single colon
# after digits and dots cannot be a bare IPv6 address, so that one never loses a group.
# The part before the first colon excludes `:`, so there is one way to split and no backtracking.
_HOP_WITH_PORT = re.compile(
    r"(?P<v4>[0-9.]+):[0-9]{1,5}|\[(?P<v6>[^][\s:]*:[^][\s]*)\](?::[0-9]{1,5})?"
)
# The longest real form (IPv6 with embedded IPv4, zone id, brackets, port) is about 70 characters.
_MAX_HOP_LENGTH = 100


def parse_trusted_proxies(value: str) -> tuple[IPNetwork, ...]:
    """Comma-separated IPs/CIDRs -> networks. Raises ValueError on a bad entry."""
    return tuple(
        ipaddress.ip_network(part.strip(), strict=False)
        for part in value.split(",")
        if part.strip()
    )


def _normalize(raw: str) -> IPAddress | None:
    try:
        ip = ipaddress.ip_address(raw.strip())
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def _normalize_hop(raw: str) -> IPAddress | None:
    hop = raw.strip()
    if len(hop) > _MAX_HOP_LENGTH:
        return None
    match = _HOP_WITH_PORT.fullmatch(hop)
    if match is None:
        return _normalize(hop)
    return _normalize(match["v4"] or match["v6"])


@lru_cache(maxsize=8)
def _networks(value: str) -> tuple[IPNetwork, ...]:
    return parse_trusted_proxies(value)


def _trusted(ip: IPAddress, networks: tuple[IPNetwork, ...]) -> bool:
    return any(ip.version == net.version and ip in net for net in networks)


def client_ip(request: Request, settings: Settings) -> str:
    """The direct peer, unless it is a trusted proxy; then the rightmost untrusted
    X-Forwarded-For hop (entries further left can be forged by the client)."""
    if request.client is None:
        return "unknown"
    peer = _normalize(request.client.host)
    if peer is None:
        return request.client.host
    networks = _networks(settings.trusted_proxies)
    if not _trusted(peer, networks):
        return str(peer)
    header = ",".join(request.headers.getlist("x-forwarded-for"))
    if not header:
        return str(peer)
    result = peer
    for raw in reversed(header.split(",")):
        hop = _normalize_hop(raw)
        if hop is None:
            return str(result)  # unparseable: stop at the last address we can vouch for
        result = hop
        if not _trusted(hop, networks):
            break
    return str(result)


def client_limit_key(request: Request, settings: Settings) -> str:
    """`client_ip` as a rate-limiter key: an IPv6 client gets at least a /64, so the whole /64
    counts as one (a zone id is dropped). IPv4 and unparsable values stay as they are."""
    address = client_ip(request, settings)
    ip = _normalize(address)
    if not isinstance(ip, ipaddress.IPv6Address):
        return address
    return str(ipaddress.IPv6Network((int(ip) >> 64 << 64, 64)))
