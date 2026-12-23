"""A kept (stored) API key only goes to the origin it was saved for."""

import pytest

from rumbo.ai_settings.models import UserAiProviderConfig
from tests.ai_settings.conftest import KEY, put
from tests.ai_settings.test_api import CFG, _user_id

PROVIDERS = ["anthropic", "openai_compatible", "gemini"]
STORED = "https://llm.example.com/v1"
CODE = "AI_KEY_HOST_CHANGED"


@pytest.fixture
def resolved(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Every host looked up in DNS, answered with a public address."""
    hosts: list[str] = []

    async def resolver(host: str, port: int) -> list[str]:
        hosts.append(host)
        return ["93.184.216.34"]

    monkeypatch.setattr("rumbo.integrations.url_safety._system_resolver", resolver)
    return hosts


async def _save(actor, provider: str, base_url: str | None = STORED):  # type: ignore[no-untyped-def]
    body = {"api_key": KEY, "model": "m"}
    if base_url:
        body["base_url"] = base_url
    r = await put(actor, f"{CFG}/{provider}", body)
    assert r.status_code == 200
    return r


async def _assert_refused(actor, fake_factory, db_session, provider, base_url):  # type: ignore[no-untyped-def]
    uid = await _user_id(db_session, "a@example.com")
    row = await db_session.get(UserAiProviderConfig, (uid, provider))
    before = (row.base_url, row.model, row.api_key_ciphertext)
    clients = len(fake_factory.clients)
    body = {"model": "other"}
    if base_url:
        body["base_url"] = base_url
    r = await put(actor, f"{CFG}/{provider}", body)
    assert r.status_code == 400, r.text
    assert r.json()["code"] == CODE
    assert KEY not in r.text
    assert len(fake_factory.clients) == clients
    await db_session.refresh(row)
    assert (row.base_url, row.model, row.api_key_ciphertext) == before


@pytest.mark.parametrize(
    "url",
    [
        "https://attacker.example/v1",
        "https://llm.example.com:8443/v1",
        "http://llm.example.com/v1",
        "https://llm.example.com.attacker.example/v1",
    ],
)
@pytest.mark.parametrize("provider", PROVIDERS)
async def test_new_origin_without_key_is_refused_before_any_request(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session, resolved, provider, url
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, provider)
    resolved.clear()
    await _assert_refused(a, fake_factory, db_session, provider, url)
    assert resolved == []


@pytest.mark.parametrize("provider", ["anthropic", "gemini"])
async def test_back_to_the_default_url_without_key_is_refused(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session, resolved, provider
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, provider)
    await _assert_refused(a, fake_factory, db_session, provider, None)


@pytest.mark.parametrize("provider", ["anthropic", "gemini"])
async def test_leaving_the_default_url_without_key_is_refused(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session, resolved, provider
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, provider, None)
    await _assert_refused(a, fake_factory, db_session, provider, "https://attacker.example")


@pytest.mark.parametrize("provider", PROVIDERS)
async def test_same_origin_with_new_model_and_path_keeps_the_key(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, resolved, provider
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, provider)
    url = "HTTPS://LLM.Example.com:443/v2"
    r = await put(a, f"{CFG}/{provider}", {"model": "other", "base_url": url})
    assert r.status_code == 200, r.text
    assert fake_factory.clients[-1].kwargs["api_key"] == KEY
    assert fake_factory.clients[-1].kwargs["base_url"] == url


@pytest.mark.parametrize("provider", PROVIDERS)
async def test_new_origin_with_the_key_entered_again_is_saved(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, resolved, provider
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, provider)
    r = await _save(a, provider, "https://other.example/v1")
    assert r.json()["base_url"] == "https://other.example/v1"
