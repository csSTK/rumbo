import logging
import uuid

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.models import AiUsage, UserAiProviderConfig, UserAiSettings
from rumbo.auth.models import User
from rumbo.common.crypto import get_cipher
from rumbo.integrations.llm.anthropic import DEFAULT_MODEL
from rumbo.integrations.llm.types import (
    LlmAuthError,
    LlmConnectionError,
    LlmRateLimitError,
)
from tests.ai_settings.conftest import KEY, PUBLIC_URL, put

CFG = "/api/ai-settings/providers"


async def _user_id(db: AsyncSession, email: str) -> uuid.UUID:
    return (await db.execute(select(User.id).where(User.email == email))).scalar_one()


async def _save(actor, provider="anthropic", **body):  # type: ignore[no-untyped-def]
    body.setdefault("api_key", KEY)
    return await put(actor, f"{CFG}/{provider}", body)


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.get("/api/ai-settings")).status_code == 401


async def test_get_defaults_all_not_set(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.get("/api/ai-settings")
    assert r.status_code == 200
    body = r.json()
    assert body["active_provider"] is None
    assert {p["provider"]: p["status"] for p in body["providers"]} == {
        "anthropic": "not_set",
        "openai_compatible": "not_set",
        "gemini": "not_set",
    }
    assert all(p["hint"] is None for p in body["providers"])
    assert {p["provider"]: p["default_model"] for p in body["providers"]} == {
        "anthropic": DEFAULT_MODEL,
        "openai_compatible": None,
        "gemini": None,
    }


async def test_save_checks_connection_encrypts_and_returns_hint_only(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    a = await make_actor("a@example.com")
    r = await _save(a, model="claude-opus-5-5")
    assert r.status_code == 200
    out = r.json()
    assert out["status"] == "valid"
    assert out["hint"] == "sk-ant-…a1b2"
    assert out["model"] == "claude-opus-5-5"
    assert KEY not in r.text
    # connection check ran with the key, and the client was closed
    (client,) = fake_factory.clients
    assert client.checked and client.closed
    assert client.kwargs["api_key"] == KEY
    # stored encrypted, bound to user and provider
    uid = await _user_id(db_session, "a@example.com")
    row = await db_session.get(UserAiProviderConfig, (uid, "anthropic"))
    assert row is not None and KEY.encode() not in row.api_key_ciphertext
    plain = get_cipher().decrypt(row.api_key_ciphertext.decode())
    assert plain.endswith(KEY) and str(uid) in plain and "anthropic" in plain
    # first saved provider becomes active
    g = (await a.get("/api/ai-settings")).json()
    assert g["active_provider"] == "anthropic"
    assert KEY not in str(g)


async def test_anthropic_default_model(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await _save(a)
    assert r.json()["model"] == "claude-opus-5-5"


@pytest.mark.parametrize("key", ["", "   "])
@pytest.mark.parametrize("provider", ["anthropic", "gemini", "openai_compatible"])
async def test_empty_key_rejected(make_actor, fake_factory, provider, key) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await _save(a, provider, api_key=key, model="m", base_url=PUBLIC_URL)
    assert r.status_code == 422
    assert fake_factory.clients == []


async def test_gemini_and_openai_require_model_and_openai_requires_url(  # type: ignore[no-untyped-def]
    make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    assert (await _save(a, "gemini")).status_code == 422
    assert (await _save(a, "openai_compatible", model="m")).status_code == 422
    assert (await _save(a, "openai_compatible", base_url=PUBLIC_URL)).status_code == 422
    r = await _save(a, "openai_compatible", model="m", base_url=PUBLIC_URL + "/")
    assert r.status_code == 200
    assert r.json()["base_url"] == PUBLIC_URL


@pytest.mark.parametrize(
    "url", ["http://93.184.216.34/v1", "https://127.0.0.1/v1", "https://10.0.0.5/v1"]
)
async def test_unsafe_base_url_rejected(make_actor, fake_factory, url) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await _save(a, "openai_compatible", model="m", base_url=url)
    assert r.status_code == 422
    assert fake_factory.clients == []
    r = await _save(a, "anthropic", base_url=url)
    assert r.status_code == 422


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (LlmAuthError("x"), 400),
        (LlmConnectionError("x"), 502),
        (LlmRateLimitError("x"), 429),
    ],
)
async def test_failed_check_stores_nothing_and_leaks_nothing(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session, error, status
) -> None:
    a = await make_actor("a@example.com")
    fake_factory.error = error
    r = await _save(a)
    assert r.status_code == status
    assert KEY not in r.text
    assert fake_factory.clients[0].closed
    uid = await _user_id(db_session, "a@example.com")
    assert await db_session.get(UserAiProviderConfig, (uid, "anthropic")) is None


async def test_resave_replaces_key_and_revalidates_invalid(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    from rumbo.ai_settings import service

    a = await make_actor("a@example.com")
    await _save(a)
    uid = await _user_id(db_session, "a@example.com")
    await service.mark_config_invalid(db_session, uid, "anthropic")
    assert (await a.get("/api/ai-settings")).json()["providers"][0]["status"] == "invalid"
    new_key = "sk-ant-api03-OTHEROTHEROTHEROTHEROTHEROTHEROTHER-zz99"
    r = await _save(a, api_key=new_key)
    assert r.json()["status"] == "valid" and r.json()["hint"] == "sk-ant-…zz99"
    rows = (await db_session.execute(select(UserAiProviderConfig))).scalars().all()
    assert len(rows) == 1


async def test_keep_key_rechecks_with_stored_key_and_new_model(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, model="claude-opus-5-5")
    uid = await _user_id(db_session, "a@example.com")
    r = await put(a, f"{CFG}/anthropic", {"model": "claude-sonnet-5-5"})
    assert r.status_code == 200
    assert r.json()["model"] == "claude-sonnet-5-5" and r.json()["hint"] == "sk-ant-…a1b2"
    assert KEY not in r.text
    client = fake_factory.clients[-1]
    assert client.checked and client.closed
    assert client.kwargs["api_key"] == KEY and client.kwargs["model"] == "claude-sonnet-5-5"
    await db_session.refresh(await db_session.get(UserAiProviderConfig, (uid, "anthropic")))  # type: ignore[arg-type]
    row = await db_session.get(UserAiProviderConfig, (uid, "anthropic"))
    assert row is not None and row.model == "claude-sonnet-5-5"
    assert get_cipher().decrypt(row.api_key_ciphertext.decode()).endswith(KEY)


async def test_keep_key_new_path_on_same_origin_is_checked_with_stored_key(  # type: ignore[no-untyped-def]
    make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, "openai_compatible", model="m", base_url=PUBLIC_URL)
    new_url = "https://93.184.216.34:443/v2"
    r = await put(a, f"{CFG}/openai_compatible", {"model": "m2", "base_url": new_url})
    assert r.status_code == 200 and r.json()["base_url"] == new_url
    client = fake_factory.clients[-1]
    assert client.checked and client.kwargs["base_url"] == new_url
    assert client.kwargs["api_key"] == KEY
    assert KEY not in r.text


async def test_keep_key_failed_check_keeps_stored_config(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, model="claude-opus-5-5")
    fake_factory.error = LlmAuthError("x")
    r = await put(a, f"{CFG}/anthropic", {"model": "claude-sonnet-5-5"})
    assert r.status_code == 400
    uid = await _user_id(db_session, "a@example.com")
    row = await db_session.get(UserAiProviderConfig, (uid, "anthropic"))
    await db_session.refresh(row)  # type: ignore[arg-type]
    assert row is not None and row.model == "claude-opus-5-5"


async def test_keep_key_without_stored_key_rejected(  # type: ignore[no-untyped-def]
    make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    r = await put(a, f"{CFG}/anthropic", {"model": "claude-sonnet-5-5"})
    assert r.status_code == 422
    assert fake_factory.clients == []


async def test_keep_key_never_uses_another_providers_key(  # type: ignore[no-untyped-def]
    make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await _save(a, "anthropic")
    n = len(fake_factory.clients)
    # no key stored for gemini: must not fall back to the anthropic one
    r = await put(a, f"{CFG}/gemini", {"model": "gemini-x"})
    assert r.status_code == 422
    assert len(fake_factory.clients) == n


async def test_blank_key_counts_as_missing_not_as_keep(  # type: ignore[no-untyped-def]
    make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await _save(a)
    r = await put(a, f"{CFG}/anthropic", {"api_key": "   ", "model": "x"})
    assert r.status_code == 422


async def test_delete_removes_ciphertext_and_deactivates(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    a = await make_actor("a@example.com")
    await _save(a)
    r = await a.delete(f"{CFG}/anthropic")
    assert r.status_code == 204
    uid = await _user_id(db_session, "a@example.com")
    assert await db_session.get(UserAiProviderConfig, (uid, "anthropic")) is None
    st = await db_session.get(UserAiSettings, uid)
    assert st is not None and st.active_provider is None
    body = (await a.get("/api/ai-settings")).json()
    assert body["active_provider"] is None
    assert body["providers"][0]["status"] == "not_set"
    assert (await a.delete(f"{CFG}/anthropic")).status_code == 204  # idempotent


async def test_set_active_provider(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await put(a, "/api/ai-settings/active", {"provider": "gemini"})
    assert r.status_code == 409  # no config yet
    await _save(a)
    await _save(a, "gemini", model="gemini-x")
    r = await put(a, "/api/ai-settings/active", {"provider": "gemini"})
    assert r.status_code == 200 and r.json()["active_provider"] == "gemini"
    r = await put(a, "/api/ai-settings/active", {"provider": None})
    assert r.json()["active_provider"] is None
    r = await put(a, "/api/ai-settings/active", {"provider": "bogus"})
    assert r.status_code == 422


async def test_writes_need_csrf(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.client.put(f"{CFG}/anthropic", json={"api_key": KEY})
    assert r.status_code == 403
    assert fake_factory.clients == []


async def test_users_are_isolated(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await _save(a)
    body = (await b.get("/api/ai-settings")).json()
    assert body["active_provider"] is None
    assert body["providers"][0]["status"] == "not_set"


async def test_key_never_in_responses_or_logs(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, caplog
) -> None:
    caplog.set_level(logging.DEBUG)
    a = await make_actor("a@example.com")
    responses = [await _save(a)]
    fake_factory.error = LlmAuthError(f"bad key {KEY}")
    responses.append(await _save(a, api_key=KEY + "x"))
    fake_factory.error = None
    responses += [
        await a.get("/api/ai-settings"),
        await a.get("/api/ai-settings/usage"),
        await put(a, "/api/ai-settings/active", {"provider": "anthropic"}),
        await a.delete(f"{CFG}/anthropic"),
    ]
    for r in responses:
        assert KEY not in r.text
    assert KEY not in caplog.text
    assert "SECRETSECRET" not in caplog.text


async def test_get_web_search_defaults_off_and_unsupported_without_provider(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = (await a.get("/api/ai-settings")).json()
    assert body["web_search_enabled"] is False
    assert body["web_search_supported"] is False


@pytest.mark.parametrize(
    ("provider", "extra", "supported"),
    [
        ("anthropic", {}, True),
        ("gemini", {"model": "gemini-x"}, True),
        ("openai_compatible", {"model": "m", "base_url": PUBLIC_URL}, False),
    ],
)
async def test_web_search_supported_follows_the_active_provider(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, provider, extra, supported
) -> None:
    a = await make_actor("a@example.com")
    r = await _save(a, provider, **extra)
    assert r.status_code == 200, r.text
    r = await put(a, "/api/ai-settings/active", {"provider": provider})
    assert r.json()["web_search_supported"] is supported


async def test_toggle_web_search_only_for_current_user(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    r = await put(a, "/api/ai-settings/web-search", {"enabled": True})
    assert r.status_code == 200 and r.json()["web_search_enabled"] is True
    assert (await a.get("/api/ai-settings")).json()["web_search_enabled"] is True
    assert (await b.get("/api/ai-settings")).json()["web_search_enabled"] is False
    r = await put(a, "/api/ai-settings/web-search", {"enabled": False})
    assert r.json()["web_search_enabled"] is False


async def test_toggle_web_search_keeps_active_provider(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await _save(a)
    await put(a, "/api/ai-settings/active", {"provider": "anthropic"})
    r = await put(a, "/api/ai-settings/web-search", {"enabled": True})
    assert r.json()["active_provider"] == "anthropic"


async def test_toggle_web_search_needs_session_and_csrf(client, make_actor) -> None:  # type: ignore[no-untyped-def]
    r = await client.put("/api/ai-settings/web-search", json={"enabled": True})
    assert r.status_code == 401
    a = await make_actor("a@example.com")
    r = await a.client.put("/api/ai-settings/web-search", json={"enabled": True})
    assert r.status_code == 403


def test_factory_reports_web_search_support_per_provider_and_endpoint() -> None:
    from rumbo.ai_settings.factory import web_search_supported

    assert web_search_supported("anthropic", None) is True
    assert web_search_supported("gemini", None) is True
    assert web_search_supported("openai_compatible", "https://api.openai.com/v1") is True
    assert web_search_supported("openai_compatible", "https://llm.example.com/v1") is False
    assert web_search_supported("openai_compatible", None) is False


@pytest.mark.parametrize("feature", ["reflow", "hints", "import"])
async def test_usage_summary_includes_every_stored_feature(  # type: ignore[no-untyped-def]
    make_actor, db_session, feature
) -> None:
    a = await make_actor("a@example.com")
    uid = await _user_id(db_session, "a@example.com")
    db_session.add(AiUsage(user_id=uid, feature=feature, provider="anthropic", model="m"))
    await db_session.commit()
    r = await a.get("/api/ai-settings/usage")
    assert r.status_code == 200, r.text
    assert [f["feature"] for f in r.json()["by_feature"]] == [feature]


async def test_usage_summary_counts_web_searches_per_feature_and_in_total(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    uid = await _user_id(db_session, "a@example.com")
    for feature, n in (("chat", 2), ("chat", 1), ("draft", 0)):
        db_session.add(
            AiUsage(user_id=uid, feature=feature, provider="anthropic", model="m", web_searches=n)
        )
    await db_session.commit()
    body = (await a.get("/api/ai-settings/usage")).json()
    by = {f["feature"]: f["web_searches"] for f in body["by_feature"]}
    assert by == {"chat": 3, "draft": 0}
    assert body["totals"]["web_searches"] == 3
