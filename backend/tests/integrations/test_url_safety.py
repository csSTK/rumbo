import asyncio
import gzip
import time
import tracemalloc
import zlib
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
import pytest

from rumbo.integrations import url_safety
from rumbo.integrations.url_safety import (
    SafeAsyncTransport,
    UnsafeUrlError,
    create_safe_client,
    validate_base_url,
)


@pytest.fixture(autouse=True)
def _settings_env(monkeypatch: pytest.MonkeyPatch):
    from rumbo.config import get_settings

    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/db")
    monkeypatch.setenv("RUMBO_SECRET_KEY", "k")
    monkeypatch.delenv("RUMBO_AI_ALLOW_PRIVATE_URLS", raising=False)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def resolver_for(mapping: dict[str, list[str]]):
    calls: list[str] = []

    async def resolve(host: str, port: int) -> list[str]:
        calls.append(host)
        return mapping[host]

    resolve.calls = calls  # type: ignore[attr-defined]
    return resolve


PUBLIC = resolver_for({"api.example.com": ["93.184.216.34"]})


async def test_public_https_url_is_accepted_and_normalized() -> None:
    url = await validate_base_url("https://api.example.com/v1/", resolver=PUBLIC)
    assert url == "https://api.example.com/v1"


@pytest.mark.parametrize(
    "url",
    [
        "http://api.example.com/v1",
        "ftp://api.example.com",
        "file:///etc/passwd",
        "api.example.com",
        "https://",
        "https://user:pw@api.example.com/",
        "",
    ],
)
async def test_non_https_or_malformed_urls_are_rejected(url: str) -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url(url, resolver=PUBLIC)


@pytest.mark.parametrize(
    "host",
    [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",  # noqa: S104
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        "[::1]",
        "[::]",
        "[fe80::1]",
        "[fc00::1]",
        "[fd12:3456::1]",
        "[ff02::1]",
        "[::ffff:127.0.0.1]",
        "[::ffff:7f00:1]",
        "[::ffff:10.0.0.1]",
        "[64:ff9b::7f00:1]",
        "[2002:7f00:1::]",
        "[::7f00:1]",
        "[::a00:1]",
        "[::ffff:0:7f00:1]",
        "[fec0::1]",
        "[::a9fe:a9fe]",  # IPv4-compatible form of 169.254.169.254
        "[::ffff:0:a9fe:a9fe]",  # SIIT form of 169.254.169.254
        "[::169.254.169.254]",
        "[::ffff:0:169.254.169.254]",
        "2130706433",  # decimal 127.0.0.1
        "0x7f000001",  # hex
        "0177.0.0.1",  # octal
        "127.1",  # short form
        "017700000001",  # octal whole
    ],
)
async def test_blocked_ip_literals_are_rejected(host: str) -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url(f"https://{host}/v1", resolver=resolver_for({}))


async def test_public_ip_literal_is_accepted() -> None:
    assert await validate_base_url("https://93.184.216.34/v1", resolver=resolver_for({}))


async def test_hostname_resolving_to_private_is_rejected() -> None:
    r = resolver_for({"evil.example": ["127.0.0.1"]})
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("https://evil.example", resolver=r)


async def test_hostname_with_any_private_address_is_rejected() -> None:
    r = resolver_for({"mixed.example": ["93.184.216.34", "10.0.0.1"]})
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("https://mixed.example", resolver=r)


async def test_unresolvable_host_is_rejected() -> None:
    async def fail(host: str, port: int) -> list[str]:
        raise OSError("nope")

    with pytest.raises(UnsafeUrlError):
        await validate_base_url("https://nx.example", resolver=fail)


async def test_allow_private_flag_permits_private_targets() -> None:
    r = resolver_for({"ollama.lan": ["192.168.1.10"]})
    assert await validate_base_url("https://ollama.lan", allow_private=True, resolver=r)
    assert await validate_base_url("https://127.0.0.1:11434", allow_private=True, resolver=r)


async def test_http_to_private_targets_is_accepted_with_flag() -> None:
    r = resolver_for({"ollama.lan": ["192.168.1.10"]})
    assert await validate_base_url("http://127.0.0.1:11434", allow_private=True, resolver=r)
    assert await validate_base_url(
        "http://localhost:11434/",
        allow_private=True,
        resolver=resolver_for({"localhost": ["127.0.0.1"]}),
    )
    assert await validate_base_url("http://ollama.lan", allow_private=True, resolver=r)


async def test_http_to_public_targets_is_rejected_even_with_flag() -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("http://api.example.com", allow_private=True, resolver=PUBLIC)
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("http://93.184.216.34", allow_private=True, resolver=PUBLIC)
    mixed = resolver_for({"mixed.example": ["93.184.216.34", "10.0.0.1"]})
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("http://mixed.example", allow_private=True, resolver=mixed)


LINK_LOCAL_HTTP = [
    "http://169.254.169.254/latest/meta-data",
    "http://[fe80::1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://meta.example/",
    # deprecated IPv4-compatible ::/96 and SIIT ::ffff:0:0:0/96 forms of 169.254/16
    "http://[::a9fe:a9fe]/",
    "http://[::ffff:0:a9fe:a9fe]/",
    "http://[::169.254.169.254]/",
    "http://[::ffff:0:169.254.169.254]/",
]
LINK_LOCAL_RESOLVER = resolver_for({"meta.example": ["169.254.169.254"]})


@pytest.mark.parametrize("url", LINK_LOCAL_HTTP)
async def test_http_to_link_local_is_rejected_even_with_flag(url: str) -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url(url, allow_private=True, resolver=LINK_LOCAL_RESOLVER)


async def test_http_link_local_error_names_link_local_and_cloud_metadata() -> None:
    with pytest.raises(UnsafeUrlError, match="link-local or cloud metadata"):
        await validate_base_url(
            "http://169.254.169.254/latest/meta-data",
            allow_private=True,
            resolver=resolver_for({}),
        )


@pytest.mark.parametrize("url", LINK_LOCAL_HTTP)
async def test_transport_http_to_link_local_is_rejected_even_with_flag(url: str) -> None:
    seen: list[httpx.Request] = []
    transport = SafeAsyncTransport(
        allow_private=True, resolver=LINK_LOCAL_RESOLVER, inner=recording_inner(seen)
    )
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(UnsafeUrlError):
            await client.get(url)
    assert seen == []


async def test_http_without_flag_is_rejected() -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("http://127.0.0.1:11434", allow_private=False, resolver=PUBLIC)
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("http://127.0.0.1:11434", resolver=PUBLIC)


async def test_transport_http_private_only_with_flag_and_rechecks_dns() -> None:
    seen: list[httpx.Request] = []
    r = resolver_for({"ollama.lan": ["192.168.1.10"]})
    transport = SafeAsyncTransport(allow_private=True, resolver=r, inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        assert (await client.get("http://ollama.lan:11434/api")).status_code == 200
    assert seen[0].url.host == "192.168.1.10"
    assert seen[0].headers["host"] == "ollama.lan:11434"
    # hostname flips to a public address between save and use: blocked
    flip = resolver_for({"ollama.lan": ["93.184.216.34"]})
    transport = SafeAsyncTransport(allow_private=True, resolver=flip, inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(UnsafeUrlError):
            await client.get("http://ollama.lan:11434/api")
    assert len(seen) == 1


async def test_allow_private_defaults_to_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RUMBO_AI_ALLOW_PRIVATE_URLS", "true")
    assert await validate_base_url("https://127.0.0.1", resolver=resolver_for({}))


# --- transport: re-check on each request, pin the validated IP -----------------


def recording_inner(seen: list[httpx.Request], redirect_to: str | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if redirect_to and len(seen) == 1:
            return httpx.Response(302, headers={"location": redirect_to})
        return httpx.Response(200, json={"ok": True})

    return httpx.MockTransport(handler)


async def test_transport_pins_validated_ip_and_keeps_host_and_sni() -> None:
    seen: list[httpx.Request] = []
    transport = SafeAsyncTransport(resolver=PUBLIC, inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        resp = await client.get("https://api.example.com/v1/models")
    assert resp.status_code == 200
    assert seen[0].url.host == "93.184.216.34"
    assert seen[0].headers["host"] == "api.example.com"
    assert seen[0].extensions["sni_hostname"] == "api.example.com"


async def test_dns_rebinding_is_blocked_at_request_time() -> None:
    answers = [["93.184.216.34"], ["127.0.0.1"]]

    async def rebinding(host: str, port: int) -> list[str]:
        return answers.pop(0)

    seen: list[httpx.Request] = []
    # validated as public when saved...
    assert await validate_base_url("https://rebind.example", resolver=rebinding)
    # ...but now resolves to loopback when used
    transport = SafeAsyncTransport(resolver=rebinding, inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(UnsafeUrlError):
            await client.get("https://rebind.example/v1")
    assert seen == []


async def test_transport_rejects_private_literal_and_http() -> None:
    seen: list[httpx.Request] = []
    transport = SafeAsyncTransport(resolver=PUBLIC, inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(UnsafeUrlError):
            await client.get("https://169.254.169.254/latest/meta-data")
        with pytest.raises(UnsafeUrlError):
            await client.get("http://api.example.com/")
    assert seen == []


async def test_redirect_to_private_host_is_rejected_when_followed() -> None:
    seen: list[httpx.Request] = []
    inner = recording_inner(seen, redirect_to="https://169.254.169.254/latest")
    transport = SafeAsyncTransport(resolver=PUBLIC, inner=inner)
    async with httpx.AsyncClient(transport=transport, follow_redirects=True) as client:
        with pytest.raises(UnsafeUrlError):
            await client.get("https://api.example.com/v1")
    assert len(seen) == 1


async def test_safe_client_does_not_follow_redirects() -> None:
    seen: list[httpx.Request] = []
    inner = recording_inner(seen, redirect_to="https://169.254.169.254/latest")
    async with create_safe_client(resolver=PUBLIC, inner=inner) as client:
        resp = await client.get("https://api.example.com/v1")
    assert resp.status_code == 302
    assert len(seen) == 1


async def test_transport_allow_private_flag() -> None:
    r = resolver_for({"ollama.lan": ["192.168.1.10"]})
    seen: list[httpx.Request] = []
    transport = SafeAsyncTransport(allow_private=True, resolver=r, inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        resp = await client.get("https://ollama.lan/v1")
    assert resp.status_code == 200
    assert seen[0].url.host == "192.168.1.10"


async def test_transport_pins_public_ipv6_literal_with_port() -> None:
    seen: list[httpx.Request] = []
    transport = SafeAsyncTransport(resolver=resolver_for({}), inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        resp = await client.get("https://[2606:4700::1111]:8443/v1")
    assert resp.status_code == 200
    assert seen[0].url.host == "2606:4700::1111"
    assert seen[0].url.port == 8443
    assert seen[0].headers["host"] == "[2606:4700::1111]:8443"


async def test_transport_pins_hostname_resolving_to_public_ipv6() -> None:
    seen: list[httpx.Request] = []
    r = resolver_for({"v6.example": ["2606:4700::1111"]})
    transport = SafeAsyncTransport(resolver=r, inner=recording_inner(seen))
    async with httpx.AsyncClient(transport=transport) as client:
        resp = await client.get("https://v6.example:8443/v1")
    assert resp.status_code == 200
    assert seen[0].url.host == "2606:4700::1111"
    assert seen[0].url.port == 8443
    assert seen[0].headers["host"] == "v6.example:8443"
    assert seen[0].extensions["sni_hostname"] == "v6.example"


# --- http metadata endpoints and legacy IPv6 forms of link-local (j9p.34) ------

# Alibaba Cloud metadata sits in CGNAT space (100.64/10) and is plain http, so the
# CGNAT allowance for Tailscale must not reach it.
METADATA_HTTP = [
    "http://100.100.100.200/latest/meta-data",
    "http://[::ffff:100.100.100.200]/",
    "http://[::ffff:0:100.100.100.200]/",
    "http://[64:ff9b::6464:64c8]/",  # NAT64 form of 100.100.100.200
    "http://metadata.example/",
]
METADATA_RESOLVER = resolver_for(
    {
        "metadata.example": ["100.100.100.200"],
    }
)


@pytest.mark.parametrize("url", METADATA_HTTP)
async def test_http_to_metadata_endpoints_is_rejected_even_with_flag(url: str) -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url(url, allow_private=True, resolver=METADATA_RESOLVER)


@pytest.mark.parametrize("url", METADATA_HTTP)
async def test_transport_http_to_metadata_endpoints_is_rejected_even_with_flag(
    url: str,
) -> None:
    seen: list[httpx.Request] = []
    transport = SafeAsyncTransport(
        allow_private=True, resolver=METADATA_RESOLVER, inner=recording_inner(seen)
    )
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(UnsafeUrlError):
            await client.get(url)
    assert seen == []


async def test_http_to_cgnat_tailscale_address_is_accepted_with_flag() -> None:
    # Documented allowance: CGNAT (100.64.0.0/10) counts as private for http with the flag.
    assert await validate_base_url(
        "http://100.64.0.7:11434", allow_private=True, resolver=resolver_for({})
    )
    assert await validate_base_url(
        "http://[::ffff:100.64.0.7]:11434", allow_private=True, resolver=resolver_for({})
    )


async def test_https_to_cgnat_is_still_rejected_without_flag() -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("https://100.64.0.7", allow_private=False, resolver=PUBLIC)


# --- https link-local and metadata targets under the flag (j9p.42) -------------

LINK_LOCAL_HTTPS = [
    "https://169.254.169.254/latest/meta-data",
    "https://[fe80::1]/",
    "https://[::ffff:169.254.169.254]/",
    "https://[64:ff9b::a9fe:a9fe]/",
    "https://[::a9fe:a9fe]/",
    "https://[::ffff:0:a9fe:a9fe]/",
    "https://2852039166/",  # legacy decimal IPv4 of 169.254.169.254
    "https://0xa9.0xfe.0xa9.0xfe/",  # legacy hex IPv4
    "https://meta.example/",
    "https://100.100.100.200/latest/meta-data",
    "https://[::ffff:100.100.100.200]/",
    "https://[64:ff9b::6464:64c8]/",
    "https://metadata.example/",
    "https://[2001:0:4136:e378:8000:63bf:5601:5601]/",  # Teredo wrapping 169.254.169.254
    "https://[2001::5601:5601]/",
    "https://[2001:0:4136:e378:8000:63bf:9b9b:9b37]/",  # Teredo wrapping 100.100.100.200
]
HTTPS_RESOLVER = resolver_for(
    {"meta.example": ["169.254.169.254"], "metadata.example": ["100.100.100.200"]}
)


@pytest.mark.parametrize("url", LINK_LOCAL_HTTPS)
async def test_https_to_link_local_and_metadata_is_rejected_with_flag(url: str) -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url(url, allow_private=True, resolver=HTTPS_RESOLVER)


@pytest.mark.parametrize("url", LINK_LOCAL_HTTPS)
async def test_transport_https_to_link_local_and_metadata_is_rejected_with_flag(
    url: str,
) -> None:
    seen: list[httpx.Request] = []
    transport = SafeAsyncTransport(
        allow_private=True, resolver=HTTPS_RESOLVER, inner=recording_inner(seen)
    )
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(UnsafeUrlError):
            await client.get(url)
    assert seen == []


async def test_https_to_private_loopback_and_cgnat_is_accepted_with_flag() -> None:
    for url in (
        "https://127.0.0.1:11434",
        "https://10.0.0.5",
        "https://100.64.0.7:11434",
        "https://[::1]:11434",
    ):
        assert await validate_base_url(url, allow_private=True, resolver=resolver_for({}))
    local = resolver_for({"ollama.lan": ["192.168.1.20"]})
    assert await validate_base_url("https://ollama.lan", allow_private=True, resolver=local)


async def test_https_link_local_is_rejected_without_flag() -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url(
            "https://169.254.169.254", allow_private=False, resolver=resolver_for({})
        )


TEREDO_FORBIDDEN = [
    "[2001:0:4136:e378:8000:63bf:5601:5601]",  # client 169.254.169.254
    "[2001::5601:5601]",
    "[2001:0:4136:e378:8000:63bf:9b9b:9b37]",  # client 100.100.100.200
]


@pytest.mark.parametrize("host", TEREDO_FORBIDDEN)
@pytest.mark.parametrize("scheme", ["http", "https"])
@pytest.mark.parametrize("allow_private", [True, False])
async def test_teredo_wrapped_link_local_and_metadata_is_rejected(
    host: str, scheme: str, allow_private: bool
) -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url(
            f"{scheme}://{host}/", allow_private=allow_private, resolver=resolver_for({})
        )


async def test_teredo_wrapping_private_client_is_accepted_with_flag() -> None:
    # Client 10.0.0.5 (not link-local, not metadata): ~0x0a000005 = 0xf5fffffa
    url = "https://[2001::f5ff:fffa]/"
    assert await validate_base_url(url, allow_private=True, resolver=resolver_for({}))


# --- answer size and time limits -------------------------------------------------------


class _Parts(httpx.AsyncByteStream):
    def __init__(self, parts: list[bytes], pause: float = 0.0) -> None:
        self.parts, self.pause, self.sent, self.closed = parts, pause, 0, False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for part in self.parts:
            await asyncio.sleep(self.pause)
            self.sent += 1
            yield part

    async def aclose(self) -> None:
        self.closed = True


async def _fetch(body: _Parts, headers: dict[str, str] | None = None, **limits: Any) -> bytes:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers=headers, stream=body)

    async with create_safe_client(
        resolver=PUBLIC, inner=httpx.MockTransport(handler), **limits
    ) as client:
        return (await client.get("https://api.example.com/v1")).content


async def test_answer_above_the_size_cap_fails_and_is_closed() -> None:
    body = _Parts([b"x" * 400] * 10)
    with pytest.raises(httpx.TransportError):
        await _fetch(body, max_response_bytes=1000)
    assert body.sent == 3
    assert body.closed


async def test_answer_at_the_size_cap_is_returned() -> None:
    assert await _fetch(_Parts([b"x" * 1000]), max_response_bytes=1000) == b"x" * 1000


@pytest.mark.parametrize("encoding", ["gzip", "deflate"])
async def test_compressed_answer_stops_at_the_cap_without_unpacking_all(encoding: str) -> None:
    pack = gzip.compress if encoding == "gzip" else zlib.compress
    bomb = pack(bytes(64 * 1024 * 1024), 9)
    body = _Parts([bomb])
    tracemalloc.start()
    try:
        with pytest.raises(httpx.TransportError):
            await _fetch(body, {"content-encoding": encoding}, max_response_bytes=1_000_000)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert peak < 8 * 1024 * 1024


@pytest.mark.parametrize(
    ("encoding", "pack"),
    [
        ("gzip", gzip.compress),
        ("deflate", zlib.compress),
        ("deflate", lambda data: zlib.compress(data)[2:-4]),  # raw deflate
        ("identity, gzip", gzip.compress),
    ],
)
async def test_compressed_answer_within_the_cap_is_unpacked(
    encoding: str, pack: Callable[[bytes], bytes]
) -> None:
    text = b"hello " * 50_000  # longer than one unpacking step
    packed = pack(text)
    parts = [packed[i : i + 100] for i in range(0, len(packed), 100)]
    assert await _fetch(_Parts(parts), {"content-encoding": encoding}) == text


@pytest.mark.parametrize("encoding", ["gzip, gzip", "deflate, gzip", "gzip, br, gzip"])
async def test_stacked_compression_is_rejected_before_reading(encoding: str) -> None:
    body = _Parts([gzip.compress(gzip.compress(b"x"))])
    with pytest.raises(httpx.TransportError):
        await _fetch(body, {"content-encoding": encoding})
    assert body.sent == 0
    assert body.closed


async def test_broken_compressed_answer_is_a_decoding_error() -> None:
    with pytest.raises(httpx.DecodingError):
        await _fetch(_Parts([b"not gzip at all"]), {"content-encoding": "gzip"})


async def test_drip_answer_ends_at_the_total_time() -> None:
    body = _Parts([b"x"] * 1000, pause=0.01)
    with pytest.raises(httpx.TimeoutException):
        await _fetch(body, total_timeout=0.1)
    assert body.closed


async def test_slow_response_headers_count_towards_the_total_time() -> None:
    async def handler(_request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(30)
        return httpx.Response(200)

    async with create_safe_client(
        resolver=PUBLIC, inner=httpx.MockTransport(handler), total_timeout=0.05
    ) as client:
        with pytest.raises(httpx.TimeoutException):
            await client.get("https://api.example.com/v1")


@pytest.mark.parametrize(
    ("url", "payload"),
    [
        ("https://api.example.com/v1", {"stream": True}),
        ("https://api.example.com/v1beta/models/m:streamGenerateContent?alt=sse", {}),
    ],
)
async def test_streaming_request_gets_the_stream_limits(
    url: str, payload: dict[str, object]
) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=_Parts([b"x" * 100] * 3, pause=0.03))

    async with create_safe_client(
        resolver=PUBLIC,
        inner=httpx.MockTransport(handler),
        total_timeout=0.05,
        max_response_bytes=10,
    ) as client:
        response = await client.post(url, json=payload)
    assert len(response.content) == 300


async def test_quoted_stream_flag_in_user_text_is_not_a_streaming_request() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=_Parts([b"x" * 100]))

    async with create_safe_client(
        resolver=PUBLIC, inner=httpx.MockTransport(handler), max_response_bytes=10
    ) as client:
        with pytest.raises(httpx.TransportError):
            await client.post("https://api.example.com/v1", json={"text": '"stream":true'})


# --- per-event limits of streamed answers ------------------------------------------------

_STREAM = {"stream": True}


async def _stream(
    parts: list[bytes],
    url: str = "https://api.example.com/v1",
    status: int = 200,
    headers: dict[str, str] | None = None,
    **limits: Any,
) -> bytes:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, headers=headers, stream=_Parts(parts))

    async with create_safe_client(
        resolver=PUBLIC, inner=httpx.MockTransport(handler), **limits
    ) as client:
        return (await client.post(url, json=_STREAM)).content


def _split(data: bytes, size: int) -> list[bytes]:
    return [data[i : i + size] for i in range(0, len(data), size)]


@pytest.mark.parametrize("end", [b"\n", b"\r\n", b"\r"])
@pytest.mark.parametrize("size", [1, 3, 10_000])
async def test_many_lines_without_a_blank_line_are_rejected(
    monkeypatch: pytest.MonkeyPatch, end: bytes, size: int
) -> None:
    monkeypatch.setattr(url_safety, "MAX_EVENT_LINES", 10)
    with pytest.raises(url_safety.ResponseLimitError):
        await _stream(_split((b"x" + end) * 30, size))


@pytest.mark.parametrize("end", [b"\n", b"\r\n", b"\r"])
@pytest.mark.parametrize("size", [1, 3, 10_000])
async def test_events_ended_by_a_blank_line_pass_unchanged(
    monkeypatch: pytest.MonkeyPatch, end: bytes, size: int
) -> None:
    monkeypatch.setattr(url_safety, "MAX_EVENT_LINES", 4)
    monkeypatch.setattr(url_safety, "MAX_EVENT_BYTES", 40)
    body = (b"event: a" + end + b"data: b" + end + end) * 20 + b"tail"
    assert await _stream(_split(body, size)) == body


async def test_blank_line_of_mixed_endings_does_not_end_an_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # the Anthropic SDK keeps collecting after "\n\r\n", so it must not reset the count
    monkeypatch.setattr(url_safety, "MAX_EVENT_LINES", 10)
    with pytest.raises(url_safety.ResponseLimitError):
        await _stream([b"x\n\r\n" * 30])


async def test_line_count_holds_across_unpacking_steps(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(url_safety, "_UNPACK_STEP", 7)
    monkeypatch.setattr(url_safety, "MAX_EVENT_LINES", 10)
    packed = gzip.compress(b"x\r\n" * 30)
    with pytest.raises(url_safety.ResponseLimitError):
        await _stream([packed], headers={"content-encoding": "gzip"})
    fine = b"data: 1\r\n\r\n" * 30
    packed = gzip.compress(fine)
    assert await _stream([packed], headers={"content-encoding": "gzip"}) == fine


@pytest.mark.parametrize(
    "body",
    [b"data: " + b"x" * 500 + b"\n\n", b"data: " + b"x" * 500, b"data: xxxxxxxx\n" * 40],
)
async def test_one_oversized_event_is_rejected(
    monkeypatch: pytest.MonkeyPatch, body: bytes
) -> None:
    monkeypatch.setattr(url_safety, "MAX_EVENT_BYTES", 200)
    with pytest.raises(url_safety.ResponseLimitError):
        await _stream(_split(body, 50))


async def test_stream_has_a_total_line_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(url_safety, "MAX_STREAM_LINES", 20)
    with pytest.raises(url_safety.ResponseLimitError):
        await _stream([b"data: 1\n\n" * 30])


async def test_gemini_lines_that_are_no_sse_fields_are_capped_over_the_whole_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # google-genai collects such lines across blank lines until the braces balance
    monkeypatch.setattr(url_safety, "MAX_EVENT_BYTES", 200)
    url = "https://api.example.com/v1beta/models/m:streamGenerateContent"
    with pytest.raises(url_safety.ResponseLimitError):
        await _stream([b"{\n\n" + b"[{},{}],\n\n" * 40], url=url)
    data = b"data: {}\n\n" * 100
    assert await _stream([data], url=url) == data


@pytest.mark.parametrize("status", [400, 500])
async def test_error_answer_to_a_streaming_request_gets_the_non_streaming_cap(status: int) -> None:
    with pytest.raises(url_safety.ResponseLimitError):
        await _stream([b"x" * 100], status=status, max_response_bytes=10)


# --- the event loop during a stream that is already in memory -----------------------------


def _buffered(body: bytes) -> httpx.AsyncClient:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=_Parts([body]))

    return create_safe_client(resolver=PUBLIC, inner=httpx.MockTransport(handler))


async def test_other_tasks_run_between_the_parts_of_a_buffered_stream() -> None:
    body = b"data: 1\n\n" * 20_000
    ticks = 0

    async def tick() -> None:
        nonlocal ticks
        while True:
            await asyncio.sleep(0)
            ticks += 1

    async with _buffered(body) as client:
        async with client.stream("POST", "https://api.example.com/v1", json=_STREAM) as response:
            other = asyncio.create_task(tick())
            parts = [part async for part in response.aiter_bytes()]
            other.cancel()
    assert b"".join(parts) == body
    assert len(parts) > 10
    assert max(map(len, parts)) <= 16 * 1024
    assert ticks >= len(parts) - 1


async def test_deadline_counts_the_time_spent_processing_parts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(url_safety, "STREAM_TOTAL_TIMEOUT_SECONDS", 0.05)
    seen = 0
    async with _buffered(b"data: 1\n\n" * 20_000) as client:
        with pytest.raises(httpx.ReadTimeout):
            async with client.stream("POST", "https://api.example.com/v1", json=_STREAM) as r:
                async for _ in r.aiter_bytes():
                    seen += 1
                    time.sleep(0.03)  # noqa: ASYNC251 - a reader that is busy, not waiting
    assert seen <= 3


class _SilentThenAnswer(httpx.AsyncBaseTransport):
    """Like a provider generating a long answer: nothing for `silence`, then the answer. Raises
    ReadTimeout when the read timeout httpx passes down is shorter, as httpcore would."""

    def __init__(self, silence: float) -> None:
        self.silence = silence

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        read = request.extensions["timeout"]["read"]
        await asyncio.sleep(min(self.silence, read))
        if self.silence > read:
            raise httpx.ReadTimeout("silent", request=request)
        return httpx.Response(200, content=b"answer")


async def test_non_streamed_answer_may_stay_silent_longer_than_the_idle_timeout() -> None:
    async with create_safe_client(
        resolver=PUBLIC,
        inner=_SilentThenAnswer(0.2),
        timeout=0.05,
        answer_read_timeout=1.0,
        total_timeout=2.0,
    ) as client:
        response = await client.post("https://api.example.com/v1", json={"max_tokens": 3000})
    assert response.content == b"answer"


async def test_silent_non_streamed_answer_still_ends_at_the_total_time() -> None:
    async with create_safe_client(
        resolver=PUBLIC,
        inner=_SilentThenAnswer(5.0),
        timeout=0.05,
        answer_read_timeout=30.0,
        total_timeout=0.2,
    ) as client:
        with pytest.raises(httpx.ReadTimeout):
            await client.post("https://api.example.com/v1", json={})


async def test_streamed_answer_keeps_the_idle_timeout() -> None:
    async with create_safe_client(
        resolver=PUBLIC,
        inner=_SilentThenAnswer(0.2),
        timeout=0.05,
        answer_read_timeout=1.0,
    ) as client:
        with pytest.raises(httpx.ReadTimeout):
            await client.post("https://api.example.com/v1", json={"stream": True})


async def test_client_with_its_own_timeout_keeps_it() -> None:
    async with create_safe_client(
        resolver=PUBLIC, inner=_SilentThenAnswer(0.2), timeout=0.05
    ) as client:
        with pytest.raises(httpx.ReadTimeout):
            await client.get("https://api.example.com/v1")
