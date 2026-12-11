import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

import pytest
from fastapi import Depends, FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service
from rumbo.ai_settings.deps import AiAccess, AiKeyRequired, require_ai
from rumbo.ai_settings.errors import AiError
from rumbo.ai_settings.models import AiUsage, UserAiProviderConfig
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.common.errors import register_error_handlers
from rumbo.config import Settings
from rumbo.integrations.llm.types import Usage
from tests.ai_settings.conftest import KEY, put

CFG = "/api/ai-settings/providers"


async def _user(db: AsyncSession, email: str) -> User:
    return (await db.execute(select(User).where(User.email == email))).scalar_one()


async def test_require_ai_without_config_is_403_ai_key_required(db_session, make_actor) -> None:  # type: ignore[no-untyped-def]
    await make_actor("a@example.com")
    user = await _user(db_session, "a@example.com")
    with pytest.raises(AiKeyRequired) as e:
        await require_ai(user, db_session)
    assert e.value.status_code == 403 and e.value.code == "AI_KEY_REQUIRED"


async def test_require_ai_response_shape(db_session, make_actor) -> None:  # type: ignore[no-untyped-def]
    await make_actor("a@example.com")
    user = await _user(db_session, "a@example.com")
    app = FastAPI()
    register_error_handlers(app)

    @app.get("/x")
    async def x(access: Annotated[AiAccess, Depends(require_ai)]) -> dict[str, str]:
        return {"provider": access.provider}

    async def sess():  # type: ignore[no-untyped-def]
        yield db_session

    app.dependency_overrides[current_user] = lambda: user
    app.dependency_overrides[get_session] = sess
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        r = await c.get("/x")
    assert r.status_code == 403
    assert r.json()["code"] == "AI_KEY_REQUIRED"


async def test_require_ai_returns_active_valid_config(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await put(a, f"{CFG}/anthropic", {"api_key": KEY})
    user = await _user(db_session, "a@example.com")
    access = await require_ai(user, db_session)
    assert access.provider == "anthropic" and access.model == "claude-opus-5-5"
    assert access.user_id == user.id
    client = access.client()  # decrypts the stored key and builds a client
    assert client.kwargs["api_key"] == KEY  # type: ignore[attr-defined]


async def test_invalid_config_blocks_ai_and_helper_marks_it(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await put(a, f"{CFG}/anthropic", {"api_key": KEY})
    user = await _user(db_session, "a@example.com")
    await service.mark_config_invalid(db_session, user.id, "anthropic")
    with pytest.raises(AiKeyRequired):
        await require_ai(user, db_session)
    body = (await a.get("/api/ai-settings")).json()
    assert body["providers"][0]["status"] == "invalid"
    assert KEY not in str(body)


async def test_inactive_provider_means_no_ai(db_session, make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await put(a, f"{CFG}/anthropic", {"api_key": KEY})
    await put(a, "/api/ai-settings/active", {"provider": None})
    user = await _user(db_session, "a@example.com")
    with pytest.raises(AiKeyRequired):
        await require_ai(user, db_session)


async def test_record_usage_and_30_day_summary(db_session, make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    uid = (await _user(db_session, "a@example.com")).id
    u = Usage(input_tokens=100, output_tokens=50, cache_read_tokens=10, cache_write_tokens=5)
    await service.record_usage(db_session, uid, "draft", "anthropic", "m", u)
    await service.record_usage(db_session, uid, "draft", "anthropic", "m", u)
    await service.record_usage(db_session, uid, "chat", "gemini", "g", Usage(input_tokens=7))
    old = AiUsage(
        user_id=uid,
        feature="chat",
        provider="gemini",
        model="g",
        input_tokens=999,
        created_at=datetime.now(UTC) - timedelta(days=40),
    )
    db_session.add(old)
    await db_session.flush()
    r = await a.get("/api/ai-settings/usage")
    assert r.status_code == 200
    body = r.json()
    assert body["days"] == 30
    by = {f["feature"]: f for f in body["by_feature"]}
    assert by["draft"]["calls"] == 2
    assert by["draft"]["input_tokens"] == 200 and by["draft"]["output_tokens"] == 100
    assert by["draft"]["cache_read_tokens"] == 20
    assert by["chat"]["calls"] == 1 and by["chat"]["input_tokens"] == 7  # 40-day-old row excluded
    assert body["totals"]["input_tokens"] == 207


async def test_usage_is_per_user(db_session, make_actor) -> None:  # type: ignore[no-untyped-def]
    await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    uid = (await _user(db_session, "a@example.com")).id
    await service.record_usage(db_session, uid, "draft", "anthropic", "m", Usage(input_tokens=1))
    assert (await b.get("/api/ai-settings/usage")).json()["by_feature"] == []


async def test_daily_limits(db_session, make_actor) -> None:  # type: ignore[no-untyped-def]
    await make_actor("a@example.com")
    uid = (await _user(db_session, "a@example.com")).id
    cfg = Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="s",  # type: ignore[arg-type]  # noqa: S106
        ai_daily_limit_drafts=2,
    )
    await service.check_daily_limit(db_session, uid, "draft", cfg)
    for _ in range(2):
        await service.record_usage(db_session, uid, "draft", "anthropic", "m", Usage())
    with pytest.raises(Exception) as e:
        await service.check_daily_limit(db_session, uid, "draft", cfg)
    assert getattr(e.value, "status_code", None) == 429
    assert getattr(e.value, "code", None) == "AI_DAILY_LIMIT"
    # other features and other users are unaffected; unlimited features never raise
    await service.check_daily_limit(db_session, uid, "chat", cfg)
    await service.check_daily_limit(db_session, uuid.uuid4(), "draft", cfg)
    await service.check_daily_limit(db_session, uid, "repair", cfg)


def test_default_limits() -> None:
    s = Settings(_env_file=None, database_url="x", secret_key="s")  # type: ignore[arg-type,call-arg]  # noqa: S106
    assert (s.ai_daily_limit_drafts, s.ai_daily_limit_extractions, s.ai_daily_limit_chat) == (
        30,
        100,
        200,
    )
    assert s.ai_daily_limit_import == 20


async def _stored(db: AsyncSession, email: str, provider: str) -> UserAiProviderConfig:
    uid = (await _user(db, email)).id
    row = await db.get(UserAiProviderConfig, (uid, provider))
    assert row is not None
    return row


def _assert_generic_500(e: pytest.ExceptionInfo[AiError]) -> None:
    assert e.value.status_code == 500 and e.value.code == "internal_error"
    assert KEY not in str(e.value.detail) and "SECRET" not in str(e.value.detail)


async def test_ciphertext_copied_to_another_user_is_rejected(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await put(a, f"{CFG}/anthropic", {"api_key": KEY})
    await make_actor("b@example.com")
    stolen = await _stored(db_session, "a@example.com", "anthropic")
    b_id = (await _user(db_session, "b@example.com")).id
    moved = UserAiProviderConfig(
        user_id=b_id,
        provider="anthropic",
        base_url=stolen.base_url,
        model=stolen.model,
        api_key_ciphertext=stolen.api_key_ciphertext,
        api_key_hint=stolen.api_key_hint,
        status="valid",
    )
    n = len(fake_factory.clients)  # includes the save-time check client
    with pytest.raises(AiError) as e:
        service.build_client_for(moved)
    _assert_generic_500(e)
    assert len(fake_factory.clients) == n  # no client is built from the copied key


async def test_ciphertext_copied_to_another_provider_is_rejected(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await put(a, f"{CFG}/anthropic", {"api_key": KEY})
    src = await _stored(db_session, "a@example.com", "anthropic")
    moved = UserAiProviderConfig(
        user_id=src.user_id,
        provider="gemini",
        base_url="https://generativelanguage.googleapis.com",
        model="gemini-x",
        api_key_ciphertext=src.api_key_ciphertext,
        api_key_hint=src.api_key_hint,
        status="valid",
    )
    n = len(fake_factory.clients)
    with pytest.raises(AiError) as e:
        service.build_client_for(moved)
    _assert_generic_500(e)
    assert len(fake_factory.clients) == n


async def test_copied_ciphertext_gives_generic_500_response(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    await put(a, f"{CFG}/anthropic", {"api_key": KEY})
    b = await make_actor("b@example.com")
    stolen = await _stored(db_session, "a@example.com", "anthropic")
    b_id = (await _user(db_session, "b@example.com")).id
    db_session.add(
        UserAiProviderConfig(
            user_id=b_id,
            provider="anthropic",
            base_url=stolen.base_url,
            model=stolen.model,
            api_key_ciphertext=stolen.api_key_ciphertext,
            api_key_hint="x",
            status="valid",
        )
    )
    await put(b, "/api/ai-settings/active", {"provider": "anthropic"})
    user_b = await _user(db_session, "b@example.com")
    app = FastAPI()
    register_error_handlers(app)

    @app.get("/x")
    async def x(access: Annotated[AiAccess, Depends(require_ai)]) -> dict[str, str]:
        access.client()
        return {}

    async def sess():  # type: ignore[no-untyped-def]
        yield db_session

    app.dependency_overrides[current_user] = lambda: user_b
    app.dependency_overrides[get_session] = sess
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        r = await c.get("/x")
    assert r.status_code == 500 and r.json()["code"] == "internal_error"
    assert KEY not in r.text and "SECRET" not in r.text


async def test_key_containing_colons_round_trips(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    odd = "sk:abc:def"
    assert (await put(a, f"{CFG}/anthropic", {"api_key": odd})).status_code == 200
    row = await _stored(db_session, "a@example.com", "anthropic")
    client = service.build_client_for(row)
    assert client.kwargs["api_key"] == odd  # type: ignore[attr-defined]
