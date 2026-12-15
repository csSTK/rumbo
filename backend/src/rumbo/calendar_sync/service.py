"""Calendar account use cases: Google OAuth connect, CalDAV connect, calendars, disconnect.

Secrets (tokens, the CalDAV password, the PKCE verifier, the OAuth code and state) are never
logged and never returned: the API exposes only the hint. The OAuth state is single use: it is
consumed with one UPDATE ... RETURNING that also checks the session binding and the expiry, so a
replay or a race cannot use it twice.
"""

import logging
import secrets
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import status
from pydantic import SecretStr
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session
from rumbo.calendar_sync import accounts
from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.models import CalendarAccount, CalendarOAuthState, TripCalendarLink
from rumbo.calendar_sync.schemas import CalDavConnectIn, CalendarAccountOut, CalendarInfoOut
from rumbo.common.auth import hash_token
from rumbo.common.crypto import SecretDecryptionError, get_cipher
from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.calendar.base import (
    AuthRevoked,
    CalendarError,
    CalendarProvider,
    CalendarUnavailable,
)
from rumbo.integrations.calendar.caldav import UnsafeCalendarUrl, validate_caldav_url
from rumbo.integrations.calendar.google import SCOPES

log = logging.getLogger(__name__)

STATE_TTL = timedelta(minutes=10)

# Result codes of the Google callback redirect (`/settings/calendar?result=<code>`).
RESULT_CONNECTED = "connected"
RESULT_DENIED = "denied"
RESULT_SCOPE_MISSING = "scope_missing"
RESULT_ALREADY_CONNECTED = "already_connected"
RESULT_FAILED = "failed"


def _error(code_status: int, code: str, message: str) -> CodedHTTPException:
    return CodedHTTPException(code_status, code, message)


async def get_account(db: AsyncSession, user_id: uuid.UUID) -> CalendarAccount | None:
    return await db.scalar(select(CalendarAccount).where(CalendarAccount.user_id == user_id))


def status_view(
    account: CalendarAccount | None, providers: CalendarProviders
) -> CalendarAccountOut:
    return CalendarAccountOut(
        provider=account.provider if account else None,
        hint=account.hint if account else None,
        status=account.status if account else None,
        providers_available=accounts.available_providers(providers),
    )


def _account_exists() -> CodedHTTPException:
    return _error(
        status.HTTP_409_CONFLICT, "calendar_account_exists", "A calendar is already connected"
    )


async def _require_connectable(db: AsyncSession, user_id: uuid.UUID, provider: str) -> None:
    """409 unless nothing is connected, or the connected account of this provider needs to be
    reconnected."""
    account = await get_account(db, user_id)
    if account is not None and not (
        account.status == "reconnect_needed" and account.provider == provider
    ):
        raise _account_exists()


async def _store_account(
    db: AsyncSession,
    user_id: uuid.UUID,
    provider: str,
    hint: str,
    credentials: str,
    caldav_url: str | None = None,
) -> CalendarAccount | None:
    """Create the account, or renew the credentials of the same account when it needs
    reconnecting (its trip links and event map stay valid). None when another account, or one
    that still works, is connected."""
    account = await db.scalar(
        select(CalendarAccount)
        .where(CalendarAccount.user_id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if account is None:
        account = CalendarAccount(
            user_id=user_id,
            provider=provider,
            credentials_encrypted=credentials,
            hint=hint,
            caldav_url=caldav_url,
        )
        db.add(account)
    elif (account.status, account.provider, account.hint) == ("reconnect_needed", provider, hint):
        account.credentials_encrypted = credentials
        account.caldav_url = caldav_url
        account.status = "active"
        account.failure_count = 0
        account.next_allowed_at = None
    else:
        await db.rollback()
        return None
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        return None
    return account


# -- Google OAuth ------------------------------------------------------------------------


async def start_google(
    db: AsyncSession, user_id: uuid.UUID, session: Session, providers: CalendarProviders
) -> str:
    if not providers.google_enabled:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            "calendar_provider_unavailable",
            "Google Calendar is not available on this server",
        )
    await _require_connectable(db, user_id, "google")
    now = datetime.now(UTC)
    # Expired and spent states are dead weight; drop them with this user's next start.
    await db.execute(
        delete(CalendarOAuthState).where(
            CalendarOAuthState.user_id == user_id,
            (CalendarOAuthState.expires_at < now) | (CalendarOAuthState.used_at.is_not(None)),
        )
    )
    oauth = providers.google_oauth()
    state = secrets.token_urlsafe(32)
    verifier = _new_verifier()
    db.add(
        CalendarOAuthState(
            state_hash=hash_token(state),
            user_id=user_id,
            session_hash=session.session_hash,
            code_verifier_encrypted=get_cipher().encrypt(verifier),
            expires_at=now + STATE_TTL,
        )
    )
    url = oauth.authorization_url(state, verifier)
    await db.commit()
    return url


def _new_verifier() -> str:
    from rumbo.integrations.calendar.google import new_code_verifier

    return new_code_verifier()


async def _consume_state(
    db: AsyncSession, user_id: uuid.UUID, session: Session, state: str
) -> str | None:
    """Atomically mark the state used; the encrypted verifier, or None when it is unknown,
    expired, spent or belongs to another user or session."""
    row = await db.execute(
        update(CalendarOAuthState)
        .where(
            CalendarOAuthState.state_hash == hash_token(state),
            CalendarOAuthState.user_id == user_id,
            CalendarOAuthState.session_hash == session.session_hash,
            CalendarOAuthState.used_at.is_(None),
            CalendarOAuthState.expires_at > func.now(),
        )
        .values(used_at=func.now())
        .returning(CalendarOAuthState.code_verifier_encrypted)
    )
    found = row.scalar_one_or_none()
    # Commit at once: a later failure must not roll the state back to unused.
    await db.commit()
    return found


async def finish_google(
    db: AsyncSession,
    user_id: uuid.UUID,
    session: Session,
    providers: CalendarProviders,
    *,
    code: str | None,
    state: str | None,
    error: str | None,
) -> str:
    """Handle the OAuth redirect. Returns the result code for the frontend redirect; an invalid
    state raises 400 and stores nothing."""
    verifier_token = await _consume_state(db, user_id, session, state) if state else None
    if verifier_token is None:
        raise _error(status.HTTP_400_BAD_REQUEST, "invalid_state", "The connect link is not valid")
    if error is not None or not code:
        return RESULT_DENIED
    try:
        await _require_connectable(db, user_id, "google")
    except CodedHTTPException:
        return RESULT_ALREADY_CONNECTED
    try:
        verifier = get_cipher().decrypt(verifier_token)
        tokens = await providers.google_oauth().exchange_code(code, verifier)
    except CalendarError, SecretDecryptionError:
        return RESULT_FAILED
    granted = set(tokens.scope.split())
    if not set(SCOPES) <= granted:
        return RESULT_SCOPE_MISSING
    provider = providers.google(tokens)
    try:
        hint = await _google_hint(provider)
    except CalendarError:
        return RESULT_FAILED
    finally:
        await provider.aclose()
    account = await _store_account(
        db, user_id, "google", hint, accounts.encrypt_google_tokens(tokens)
    )
    return RESULT_CONNECTED if account is not None else RESULT_ALREADY_CONNECTED


async def _google_hint(provider: CalendarProvider) -> str:
    """The account email: Google names the primary calendar by it."""
    calendars = await provider.list_calendars()
    for calendar in calendars:
        if calendar.primary:
            return calendar.id
    return "Google Calendar"


# -- CalDAV -------------------------------------------------------------------------------


async def connect_caldav(
    db: AsyncSession, user_id: uuid.UUID, body: CalDavConnectIn, providers: CalendarProviders
) -> CalendarAccount:
    await _require_connectable(db, user_id, "caldav")
    try:
        url = await validate_caldav_url(body.url)
    except UnsafeCalendarUrl:
        raise _error(
            status.HTTP_400_BAD_REQUEST,
            "invalid_calendar_url",
            "The calendar server address is not allowed",
        ) from None
    username = body.username.strip()
    password: SecretStr = body.password
    provider = providers.caldav(url, username, password)
    try:
        await provider.list_calendars()
    except AuthRevoked:
        raise _error(
            status.HTTP_400_BAD_REQUEST,
            "calendar_auth_failed",
            "The calendar server refused the user name or password",
        ) from None
    except CalendarUnavailable:
        raise _error(
            status.HTTP_502_BAD_GATEWAY,
            "calendar_unreachable",
            "The calendar server could not be reached",
        ) from None
    except CalendarError:
        raise _error(
            status.HTTP_400_BAD_REQUEST,
            "calendar_connect_failed",
            "The calendar server did not answer like a calendar",
        ) from None
    finally:
        await provider.aclose()
    account = await _store_account(
        db,
        user_id,
        "caldav",
        accounts.caldav_hint(url, username),
        accounts.encrypt_caldav_credentials(username, password),
        url,
    )
    if account is None:
        raise _account_exists()
    return account


# -- calendars and disconnect -------------------------------------------------------------


async def list_calendars(
    db: AsyncSession, user_id: uuid.UUID, providers: CalendarProviders
) -> list[CalendarInfoOut]:
    account = await get_account(db, user_id)
    if account is None:
        raise _error(status.HTTP_404_NOT_FOUND, "no_calendar_account", "No calendar is connected")
    if account.status != "active":
        raise _error(
            status.HTTP_409_CONFLICT,
            "calendar_reconnect_needed",
            "The calendar needs to be reconnected",
        )
    try:
        provider = accounts.provider_for(account, providers)
    except AuthRevoked:
        return await _reconnect_needed(db, account)
    try:
        calendars = await provider.list_calendars()
    except AuthRevoked:
        return await _reconnect_needed(db, account)
    except CalendarUnavailable:
        raise _error(
            status.HTTP_502_BAD_GATEWAY,
            "calendar_unreachable",
            "The calendar provider could not be reached",
        ) from None
    except CalendarError:
        raise _error(
            status.HTTP_502_BAD_GATEWAY,
            "calendar_unavailable",
            "The calendar provider failed",
        ) from None
    finally:
        await provider.aclose()
    await db.commit()  # a refreshed Google token was written back
    return [
        CalendarInfoOut(
            id=c.id, name=c.name, primary=c.primary, writable=c.writable, timezone=c.timezone
        )
        for c in calendars
    ]


async def _reconnect_needed(db: AsyncSession, account: CalendarAccount) -> list[CalendarInfoOut]:
    account.status = "reconnect_needed"
    await db.commit()
    raise _error(
        status.HTTP_409_CONFLICT,
        "calendar_reconnect_needed",
        "The calendar needs to be reconnected",
    )


async def disconnect(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Mark the account 'disconnecting' and its links 'removing': the push job deletes the
    created events, then the account row and its credentials. Without links nothing is left to
    clean up, so the account is deleted at once. Idempotent."""
    account = await get_account(db, user_id)
    if account is None:
        return
    has_links = await db.scalar(
        select(TripCalendarLink.id).where(TripCalendarLink.account_id == account.id).limit(1)
    )
    if has_links is None:
        await db.delete(account)
    else:
        await db.execute(
            update(TripCalendarLink)
            .where(TripCalendarLink.account_id == account.id)
            .values(status="removing")
        )
        account.status = "disconnecting"
    await db.commit()
