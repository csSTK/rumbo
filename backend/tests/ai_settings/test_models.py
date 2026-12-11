import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.models import AiUsage, UserAiProviderConfig, UserAiSettings
from rumbo.auth.models import User


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


def _config(user: User, provider: str = "anthropic", **kw: object) -> UserAiProviderConfig:
    values: dict[str, object] = {
        "user_id": user.id,
        "provider": provider,
        "base_url": "https://api.anthropic.com",
        "model": "claude-opus-5-5",
        "api_key_ciphertext": b"\x00\x01cipher",
        "api_key_hint": "sk-ant-…a1b2",
        "status": "valid",
    }
    values.update(kw)
    return UserAiProviderConfig(**values)


async def test_settings_default_to_ai_off(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    settings = UserAiSettings(user_id=user.id)
    db_session.add(settings)
    await db_session.flush()
    assert settings.active_provider is None
    assert settings.updated_at is not None


async def test_settings_reject_unknown_provider(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(UserAiSettings(user_id=user.id, active_provider="mistral"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_config_stores_ciphertext_and_hint_only(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    config = _config(user)
    db_session.add(config)
    await db_session.flush()
    assert config.verified_at is None
    assert config.last_error is None
    columns = {c.name for c in UserAiProviderConfig.__table__.columns}
    assert {"api_key_ciphertext", "api_key_hint"} <= columns
    assert "api_key" not in columns
    await db_session.refresh(config)
    assert config.api_key_ciphertext == b"\x00\x01cipher"


async def test_config_is_unique_per_user_and_provider(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_config(user))
    db_session.add(_config(user, "gemini", base_url="https://g.example"))
    await db_session.flush()
    db_session.add(_config(user))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_config_rejects_bad_provider_and_status(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_config(user, "mistral"))
    with pytest.raises(IntegrityError):
        await db_session.flush()
    await db_session.rollback()
    user = await _user(db_session, "b@example.com")
    db_session.add(_config(user, status="maybe"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_usage_rows_and_validation(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    usage = AiUsage(
        user_id=user.id,
        feature="draft",
        provider="anthropic",
        model="claude-opus-5-5",
        input_tokens=10,
        output_tokens=5,
    )
    db_session.add(usage)
    await db_session.flush()
    assert usage.id is not None
    assert usage.cache_read_tokens == 0
    assert usage.created_at is not None
    db_session.add(AiUsage(user_id=user.id, feature="poem", provider="anthropic", model="m"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_usage_rejects_negative_tokens(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(
        AiUsage(user_id=user.id, feature="chat", provider="gemini", model="m", input_tokens=-1)
    )
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deleting_user_removes_ai_rows(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(UserAiSettings(user_id=user.id, active_provider="anthropic"))
    db_session.add(_config(user))
    db_session.add(AiUsage(user_id=user.id, feature="chat", provider="anthropic", model="m"))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    for model in (UserAiSettings, UserAiProviderConfig, AiUsage):
        assert (await db_session.execute(select(model))).first() is None


async def test_web_search_defaults_to_off_and_zero_searches(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    settings = UserAiSettings(user_id=user.id)
    usage = AiUsage(user_id=user.id, feature="chat", provider="anthropic", model="m")
    db_session.add_all([settings, usage])
    await db_session.flush()
    await db_session.refresh(settings)
    await db_session.refresh(usage)
    assert settings.web_search_enabled is False
    assert usage.web_searches == 0


def test_feature_literal_covers_every_stored_feature() -> None:
    from typing import get_args

    from rumbo.ai_settings.models import FEATURES
    from rumbo.ai_settings.schemas import Feature

    assert set(get_args(Feature)) == set(FEATURES)
