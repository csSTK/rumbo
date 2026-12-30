import asyncio
import uuid
from datetime import UTC, datetime, timedelta

import httpx
from sqlalchemy import delete, func, select, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import factory
from rumbo.ai_settings.errors import AiDailyLimitReached, AiError
from rumbo.ai_settings.models import AiUsage, UserAiProviderConfig, UserAiSettings
from rumbo.ai_settings.schemas import (
    AiSettingsOut,
    FeatureUsage,
    Provider,
    ProviderConfigIn,
    ProviderOut,
    UsageSummary,
    UsageTotals,
)
from rumbo.common.crypto import SecretDecryptionError, get_cipher, key_hint
from rumbo.config import Settings
from rumbo.integrations.llm.anthropic import DEFAULT_MODEL as ANTHROPIC_DEFAULT_MODEL
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import (
    LlmAuthError,
    LlmConnectionError,
    LlmError,
    LlmRateLimitError,
    Usage,
)
from rumbo.integrations.url_safety import UnsafeUrlError, validate_base_url

PROVIDERS: tuple[Provider, ...] = ("anthropic", "openai_compatible", "gemini")
USAGE_DAYS = 30
# The check runs inside the request that saves a key; this also covers the SDKs' one retry.
CHECK_CONNECTION_TIMEOUT_SECONDS = 60.0
# Provider endpoints used when the user gives no base URL (stored, as the column is NOT NULL).
DEFAULT_BASE_URLS = {
    "anthropic": "https://api.anthropic.com",
    "gemini": "https://generativelanguage.googleapis.com",
}


def _bad(message: str, status: int = 422) -> AiError:
    return AiError(status, "bad_request" if status == 400 else "validation_error", message)


# --- key binding --------------------------------------------------------------------
# common/crypto has no associated-data support, so the owner is bound to the ciphertext by
# putting "<user_id>:<provider>:" in front of the key inside the encrypted payload.


def _seal(user_id: uuid.UUID, provider: str, api_key: str) -> bytes:
    return get_cipher().encrypt(f"{user_id}:{provider}:{api_key}").encode()


def _unseal(config: UserAiProviderConfig) -> str:
    try:
        plain = get_cipher().decrypt(config.api_key_ciphertext.decode())
    except SecretDecryptionError:
        raise AiError(500, "internal_error", "Stored API key could not be read.") from None
    owner, _, rest = plain.partition(":")
    provider, _, key = rest.partition(":")
    if owner != str(config.user_id) or provider != config.provider:
        raise AiError(500, "internal_error", "Stored API key could not be read.")
    return key


# --- reads ---------------------------------------------------------------------------


async def get_config(
    db: AsyncSession, user_id: uuid.UUID, provider: str
) -> UserAiProviderConfig | None:
    return await db.get(UserAiProviderConfig, (user_id, provider))


async def get_active_config(db: AsyncSession, user_id: uuid.UUID) -> UserAiProviderConfig | None:
    state = await db.get(UserAiSettings, user_id)
    if state is None or state.active_provider is None:
        return None
    return await get_config(db, user_id, state.active_provider)


DEFAULT_MODELS: dict[Provider, str | None] = {
    "anthropic": ANTHROPIC_DEFAULT_MODEL,
    "openai_compatible": None,
    "gemini": None,
}


def _provider_out(provider: Provider, row: UserAiProviderConfig | None) -> ProviderOut:
    default_model = DEFAULT_MODELS[provider]
    if row is None:
        return ProviderOut(provider=provider, status="not_set", default_model=default_model)
    return ProviderOut(
        provider=provider,
        status="valid" if row.status == "valid" else "invalid",
        hint=row.api_key_hint,
        base_url=row.base_url,
        model=row.model,
        default_model=default_model,
        verified_at=row.verified_at,
    )


async def get_settings_view(db: AsyncSession, user_id: uuid.UUID) -> AiSettingsOut:
    rows = (
        (
            await db.execute(
                select(UserAiProviderConfig).where(UserAiProviderConfig.user_id == user_id)
            )
        )
        .scalars()
        .all()
    )
    by_provider = {r.provider: r for r in rows}
    state = await db.get(UserAiSettings, user_id)
    active = state.active_provider if state else None
    active_row = by_provider.get(active) if active else None
    return AiSettingsOut(
        active_provider=active,
        providers=[_provider_out(p, by_provider.get(p)) for p in PROVIDERS],
        web_search_enabled=bool(state and state.web_search_enabled),
        web_search_supported=active_row is not None
        and factory.web_search_supported(active_row.provider, active_row.base_url),
    )


# --- writes --------------------------------------------------------------------------


async def _resolve_inputs(
    provider: Provider, body: ProviderConfigIn
) -> tuple[str, str, str | None]:
    """Return (model, stored base_url, base_url to pass the client). Validates the URL."""
    if provider == "anthropic":
        model = body.model or ANTHROPIC_DEFAULT_MODEL
    else:
        if not body.model:
            raise _bad("model: a model is required for this provider")
        model = body.model
    if provider == "openai_compatible" and not body.base_url:
        raise _bad("base_url: a base URL is required for this provider")
    custom: str | None = None
    if body.base_url:
        try:
            custom = await validate_base_url(body.base_url)
        except UnsafeUrlError:
            raise _bad(
                "base_url: must be https to a public host (http only for private targets)"
            ) from None
    stored = custom or DEFAULT_BASE_URLS[provider]
    return model, stored, custom


def _origin(url: str) -> tuple[str, bytes, int | None] | None:
    """(scheme, host, effective port), or None when the URL cannot be read.

    Parsed by httpx like the provider SDKs do, so this and the request agree on the host.
    """
    try:
        parsed = httpx.URL(url.strip())
    except httpx.InvalidURL:
        return None
    port = parsed.port or {"http": 80, "https": 443}.get(parsed.scheme)
    return parsed.scheme, parsed.raw_host, port


async def _stored_key(
    db: AsyncSession, user_id: uuid.UUID, provider: Provider, base_url: str | None
) -> str | None:
    """The saved key of this provider, only for the origin it was saved for.

    ``base_url`` is the requested one; None means the provider's default. Runs before the URL
    is validated, so nothing (not even DNS) reaches a new host.
    """
    existing = await get_config(db, user_id, provider)
    if existing is None:
        return None
    target = base_url or DEFAULT_BASE_URLS.get(provider)
    if target is not None:  # OpenAI-compatible without a URL fails validation
        origin = _origin(target)
        if origin is None or origin != _origin(existing.base_url):
            raise AiError(
                400,
                "AI_KEY_HOST_CHANGED",
                "The server address changed. Enter your API key again.",
            )
    return _unseal(existing)


async def _check_connection(provider: str, api_key: str, model: str, base_url: str | None) -> None:
    client: LlmClient = factory.build_client(
        provider, api_key=api_key, model=model, base_url=base_url
    )
    try:
        async with asyncio.timeout(CHECK_CONNECTION_TIMEOUT_SECONDS):
            await client.check_connection()
    except LlmAuthError:
        raise _bad("The provider rejected this API key.", 400) from None
    except LlmRateLimitError:
        raise AiError(429, "AI_RATE_LIMITED", "The provider is rate limiting this key.") from None
    except LlmConnectionError, TimeoutError:
        raise AiError(502, "AI_PROVIDER_UNREACHABLE", "Could not reach the provider.") from None
    except LlmError:
        raise AiError(502, "AI_PROVIDER_ERROR", "The provider could not verify this key.") from None
    finally:
        await client.aclose()


async def save_config(
    db: AsyncSession, user_id: uuid.UUID, provider: Provider, body: ProviderConfigIn
) -> ProviderOut:
    # Keep the stored key of *this* provider (the unseal binds user and provider). It is
    # re-checked against the new model/path, which is validated below like a new one.
    api_key = body.api_key or await _stored_key(db, user_id, provider, body.base_url)
    model, stored_url, client_url = await _resolve_inputs(provider, body)
    if api_key is None:
        raise _bad("api_key: an API key is required")
    # Ends the read transaction, so no pooled connection is held while the provider answers.
    await db.commit()
    await _check_connection(provider, api_key, model, client_url)

    sealed = _seal(user_id, provider, api_key)
    # Upserts, not get-then-insert: two first saves racing for the same user would both see
    # "no row" and the loser would hit the primary key.
    values = {
        "base_url": stored_url,
        "model": model,
        "api_key_ciphertext": sealed,
        "api_key_hint": key_hint(api_key),
        "status": "valid",
        "verified_at": datetime.now(UTC),
        "last_error": None,
    }
    row = (
        await db.execute(
            pg_insert(UserAiProviderConfig)
            .values(user_id=user_id, provider=provider, **values)
            .on_conflict_do_update(
                index_elements=[UserAiProviderConfig.user_id, UserAiProviderConfig.provider],
                set_={**values, "updated_at": func.now()},
            )
            .returning(UserAiProviderConfig)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()

    # The first saved provider becomes active; an already active one is left alone.
    await db.execute(
        pg_insert(UserAiSettings)
        .values(user_id=user_id, active_provider=provider)
        .on_conflict_do_update(
            index_elements=[UserAiSettings.user_id],
            set_={"active_provider": provider, "updated_at": func.now()},
            where=UserAiSettings.active_provider.is_(None),
        )
    )
    await db.commit()
    return _provider_out(provider, row)


async def delete_config(db: AsyncSession, user_id: uuid.UUID, provider: Provider) -> None:
    await db.execute(
        delete(UserAiProviderConfig).where(
            UserAiProviderConfig.user_id == user_id, UserAiProviderConfig.provider == provider
        )
    )
    state = await db.get(UserAiSettings, user_id)
    if state is not None and state.active_provider == provider:
        state.active_provider = None
    await db.commit()


async def set_active_provider(
    db: AsyncSession, user_id: uuid.UUID, provider: Provider | None
) -> None:
    if provider is not None and await get_config(db, user_id, provider) is None:
        raise AiError(409, "conflict", "Save an API key for this provider first.")
    state = await db.get(UserAiSettings, user_id)
    if state is None:
        state = UserAiSettings(user_id=user_id)
        db.add(state)
    state.active_provider = provider
    await db.commit()


async def set_web_search_enabled(db: AsyncSession, user_id: uuid.UUID, enabled: bool) -> None:
    state = await db.get(UserAiSettings, user_id)
    if state is None:
        state = UserAiSettings(user_id=user_id)
        db.add(state)
    state.web_search_enabled = enabled
    await db.commit()


async def mark_config_invalid(db: AsyncSession, user_id: uuid.UUID, provider: str) -> None:
    """Call when a provider answers 401 (``LlmAuthError``): the key is revoked or wrong.

    AI is off for that provider until the user saves a new key. The stored error text is
    fixed, never the provider's message.
    """
    row = await get_config(db, user_id, provider)
    if row is None:
        return
    row.status = "invalid"
    row.last_error = "The provider rejected the API key."
    await db.commit()


def build_client_for(config: UserAiProviderConfig) -> LlmClient:
    """Decrypt the stored key and build the client. The caller must ``aclose`` it."""
    custom = config.base_url if config.base_url != DEFAULT_BASE_URLS.get(config.provider) else None
    return factory.build_client(
        config.provider, api_key=_unseal(config), model=config.model, base_url=custom
    )


# --- usage and limits ---------------------------------------------------------------


async def record_usage(
    db: AsyncSession,
    user_id: uuid.UUID,
    feature: str,
    provider: str,
    model: str,
    usage: Usage,
) -> None:
    db.add(
        AiUsage(
            user_id=user_id,
            feature=feature,
            provider=provider,
            model=model,
            input_tokens=usage.input_tokens,
            output_tokens=usage.output_tokens,
            cache_read_tokens=usage.cache_read_tokens,
            web_searches=usage.web_searches,
        )
    )
    await db.commit()


def _limit_for(feature: str, settings: Settings) -> int | None:
    return {
        "draft": settings.ai_daily_limit_drafts,
        "extraction": settings.ai_daily_limit_extractions,
        "chat": settings.ai_daily_limit_chat,
        "feasibility_text": settings.ai_daily_limit_feasibility_text,
        "reflow": settings.ai_daily_limit_reflow,
        "hints": settings.ai_daily_limit_hints,
        "import": settings.ai_daily_limit_import,
        "packing": settings.ai_daily_limit_packing,
    }.get(feature)


async def reserve_usage(
    db: AsyncSession,
    user_id: uuid.UUID,
    feature: str,
    provider: str,
    model: str,
    settings: Settings,
) -> uuid.UUID:
    """Atomically check the daily limit and reserve one call (an empty usage row).

    A per-user/feature advisory lock serialises concurrent reservations, so parallel requests
    cannot overshoot the limit. The lock lasts until the commit below. Settle the row with
    ``finish_usage`` or give it back with ``release_usage``. Commits the caller's session;
    at the limit it rolls the session back (releasing the lock) and raises AiDailyLimitReached.
    """
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:k, 0))"),
        {"k": f"ai_usage:{user_id}:{feature}"},
    )
    try:
        await check_daily_limit(db, user_id, feature, settings)
    except AiDailyLimitReached:
        # end the transaction so the advisory lock is released; callers may keep using the session
        await db.rollback()
        raise
    row = AiUsage(user_id=user_id, feature=feature, provider=provider, model=model)
    db.add(row)
    await db.commit()
    return row.id


async def finish_usage(db: AsyncSession, usage_id: uuid.UUID, usage: Usage) -> None:
    row = await db.get(AiUsage, usage_id)
    if row is None:
        return
    row.input_tokens = usage.input_tokens
    row.output_tokens = usage.output_tokens
    row.cache_read_tokens = usage.cache_read_tokens
    row.web_searches = usage.web_searches
    await db.commit()


async def release_usage(db: AsyncSession, usage_id: uuid.UUID) -> None:
    """Drop a reservation when no provider call was made."""
    await db.execute(delete(AiUsage).where(AiUsage.id == usage_id))
    await db.commit()


async def check_daily_limit(
    db: AsyncSession, user_id: uuid.UUID, feature: str, settings: Settings
) -> None:
    """Raise 429 AI_DAILY_LIMIT when the user used up today's (UTC) calls for the feature."""
    limit = _limit_for(feature, settings)
    if limit is None:
        return
    start = datetime.now(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    used = await db.scalar(
        select(func.count())
        .select_from(AiUsage)
        .where(AiUsage.user_id == user_id, AiUsage.feature == feature, AiUsage.created_at >= start)
    )
    if (used or 0) >= limit:
        raise AiDailyLimitReached()


async def usage_summary(db: AsyncSession, user_id: uuid.UUID) -> UsageSummary:
    since = datetime.now(UTC) - timedelta(days=USAGE_DAYS)
    rows = (
        await db.execute(
            select(
                AiUsage.feature,
                func.count(),
                func.coalesce(func.sum(AiUsage.input_tokens), 0),
                func.coalesce(func.sum(AiUsage.output_tokens), 0),
                func.coalesce(func.sum(AiUsage.cache_read_tokens), 0),
                func.coalesce(func.sum(AiUsage.web_searches), 0),
            )
            .where(AiUsage.user_id == user_id, AiUsage.created_at >= since)
            .group_by(AiUsage.feature)
            .order_by(AiUsage.feature)
        )
    ).all()
    by_feature = [
        FeatureUsage(
            feature=f,
            calls=c,
            input_tokens=int(i),
            output_tokens=int(o),
            cache_read_tokens=int(cr),
            web_searches=int(ws),
        )
        for f, c, i, o, cr, ws in rows
    ]
    return UsageSummary(
        days=USAGE_DAYS,
        by_feature=by_feature,
        totals=UsageTotals(
            calls=sum(f.calls for f in by_feature),
            input_tokens=sum(f.input_tokens for f in by_feature),
            output_tokens=sum(f.output_tokens for f in by_feature),
            cache_read_tokens=sum(f.cache_read_tokens for f in by_feature),
            web_searches=sum(f.web_searches for f in by_feature),
        ),
    )
