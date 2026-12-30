from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.calendar_sync import accounts
from rumbo.calendar_sync.models import CalendarAccount
from rumbo.integrations.calendar.google import GoogleTokens
from tests.bookings.conftest import make_inbox_user
from tests.calendar_sync.conftest import FakeProviders

Maker = async_sessionmaker[AsyncSession]


def _tokens(name: str) -> GoogleTokens:
    return GoogleTokens(
        access_token=f"access-{name}",
        refresh_token=f"refresh-{name}",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        scope="s",
    )


async def _account(maker: Maker, tokens: GoogleTokens) -> CalendarAccount:
    user = await make_inbox_user(maker)
    async with maker() as s:
        account = CalendarAccount(
            user_id=user.id,
            provider="google",
            credentials_encrypted=accounts.encrypt_google_tokens(tokens),
            hint="me@example.com",
        )
        s.add(account)
        await s.commit()
        return account


async def _stored(maker: Maker, account: CalendarAccount) -> str:
    async with maker() as s:
        return (
            await s.execute(
                select(CalendarAccount.credentials_encrypted).where(
                    CalendarAccount.id == account.id
                )
            )
        ).scalar_one()


async def test_refresh_is_stored(maker: Maker) -> None:
    account = await _account(maker, _tokens("old"))
    providers = FakeProviders()
    async with maker() as s:
        row = await s.get(CalendarAccount, account.id)
        assert row is not None
        accounts.provider_for(row, providers)  # type: ignore[arg-type]
        assert providers.on_tokens is not None
        await providers.on_tokens(_tokens("refreshed"))
    stored = accounts._decrypt(
        account.__class__(credentials_encrypted=await _stored(maker, account))
    )
    assert stored["refresh_token"] == "refresh-refreshed"  # noqa: S105


async def test_second_refresh_of_one_run_is_stored(maker: Maker) -> None:
    account = await _account(maker, _tokens("old"))
    providers = FakeProviders()
    async with maker() as s:
        row = await s.get(CalendarAccount, account.id)
        assert row is not None
        accounts.provider_for(row, providers)  # type: ignore[arg-type]
        assert providers.on_tokens is not None
        await providers.on_tokens(_tokens("one"))
        await providers.on_tokens(_tokens("two"))
    stored = accounts._decrypt(
        account.__class__(credentials_encrypted=await _stored(maker, account))
    )
    assert stored["refresh_token"] == "refresh-two"  # noqa: S105


async def test_late_refresh_does_not_overwrite_reconnect(maker: Maker) -> None:
    account = await _account(maker, _tokens("old"))
    providers = FakeProviders()
    async with maker() as s:
        row = await s.get(CalendarAccount, account.id)
        assert row is not None
        accounts.provider_for(row, providers)  # type: ignore[arg-type]
        assert providers.on_tokens is not None
        # The user reconnects meanwhile (another session writes new credentials).
        reconnected = accounts.encrypt_google_tokens(_tokens("new"))
        async with maker() as other:
            other_row = await other.get(CalendarAccount, account.id)
            assert other_row is not None
            other_row.credentials_encrypted = reconnected
            await other.commit()
        await providers.on_tokens(_tokens("late"))
    assert await _stored(maker, account) == reconnected
