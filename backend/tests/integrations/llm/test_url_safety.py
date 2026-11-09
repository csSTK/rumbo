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


async def test_allow_private_still_requires_https() -> None:
    with pytest.raises(UnsafeUrlError):
        await validate_base_url("http://127.0.0.1:11434", allow_private=True, resolver=PUBLIC)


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
