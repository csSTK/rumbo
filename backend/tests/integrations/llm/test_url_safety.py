import httpx
import pytest

from rumbo.integrations.llm.url_safety import (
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
