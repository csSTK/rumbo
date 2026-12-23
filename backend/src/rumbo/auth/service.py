import hashlib
import hmac
import logging
import re
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import quote

from sqlalchemy import ColumnElement, delete, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import MagicLinkToken, Session, User, new_inbox_token
from rumbo.common.auth import SESSION_TTL, hash_token
from rumbo.common.locales import resolve_locale
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings
from rumbo.integrations.email import MailError, get_mailer, render_magic_link
from rumbo.trips.models import TripInvite

logger = logging.getLogger(__name__)

MAGIC_LINK_TTL = timedelta(minutes=15)
CODE_TTL = timedelta(minutes=10)
CODE_MAX_ATTEMPTS = 5

# Browser first (Edge, Opera and Chrome all say "Chrome"), then OS (Android and iOS also say
# "Linux" / "Mac OS X"). Only the coarse label is stored, never the raw User-Agent.
_BROWSERS = (
    ("Edg", "Edge"),
    ("OPR/", "Opera"),
    ("Firefox", "Firefox"),
    ("FxiOS", "Firefox"),
    ("CriOS", "Chrome"),
    ("Chrome", "Chrome"),
    ("Safari", "Safari"),
)
_SYSTEMS = (
    ("Windows", "Windows"),
    ("Android", "Android"),
    ("iPhone", "iOS"),
    ("iPad", "iOS"),
    ("Mac OS X", "macOS"),
    ("CrOS", "ChromeOS"),
    ("Linux", "Linux"),
)


def device_hint(user_agent: str | None) -> str | None:
    """A coarse label like 'Firefox on Windows' (browser and OS only), None if unrecognised."""
    ua = user_agent or ""
    browser = next((name for needle, name in _BROWSERS if needle in ua), None)
    system = next((name for needle, name in _SYSTEMS if needle in ua), None)
    if browser and system:
        return f"{browser} on {system}"
    return browser or system


def new_nonce() -> str:
    return secrets.token_urlsafe(32)


_NONCE_RE = re.compile(r"[A-Za-z0-9_-]{43}")


def well_formed_nonce(value: str | None) -> bool:
    return value is not None and _NONCE_RE.fullmatch(value) is not None


async def nonce_is_live(db: AsyncSession, nonce: str | None) -> bool:
    """Whether the nonce belongs to an unused, unexpired link (a real requester, not noise)."""
    if not nonce:
        return False
    found = await db.scalar(
        select(MagicLinkToken.id)
        .where(
            MagicLinkToken.nonce_hash == hash_token(nonce),
            MagicLinkToken.used_at.is_(None),
            MagicLinkToken.expires_at > datetime.now(UTC),
        )
        .limit(1)
    )
    return found is not None


def _code_hash(settings: Settings, row_id: uuid.UUID, code: str) -> str:
    """Keyed hash of a login code, bound to its row: a leaked database cannot brute-force the
    six digits offline without the server secret."""
    key = settings.require_secret_key().encode()
    return hmac.new(key, f"login-code:{row_id}:{code}".encode(), hashlib.sha256).hexdigest()


async def get_or_create_user(db: AsyncSession, email: str) -> User:
    """The user with this (already normalized) email, created if missing. Does not commit."""
    await db.execute(
        insert(User)
        .values(email=email, inbox_token=new_inbox_token())
        .on_conflict_do_nothing(index_elements=[User.email])
    )
    return (await db.scalars(select(User).where(User.email == email))).one()


async def rotate_inbox_token(db: AsyncSession, user_id: uuid.UUID) -> str:
    """Give the user a fresh inbox token (the old plus-address stops routing) and return it.
    Does not commit."""
    token = new_inbox_token()
    await db.execute(update(User).where(User.id == user_id).values(inbox_token=token))
    return token


async def _may_sign_up(db: AsyncSession, settings: Settings, email: str) -> bool:
    """A new account needs an open instance, an allowlist match or a pending trip invite."""
    if settings.signup_allowed(email):
        return True
    invited = await db.scalar(
        select(TripInvite.id)
        .where(TripInvite.email == email, TripInvite.status == "pending")
        .limit(1)
    )
    return invited is not None


async def request_magic_link(
    db: AsyncSession,
    settings: Settings,
    email: str,
    *,
    mail_cap: RateLimiter | None = None,
    nonce: str | None = None,
    user_agent: str | None = None,
    locale: str | None = None,
) -> None:
    """Mail a single-use login link. A new address gets no user row yet: the account is created
    when the link is used. Never raises for mail problems and does the same (and answers the
    same) for new, known and not-allowed addresses, so the caller cannot be used to find out
    which addresses have an account. `mail_cap` is the instance-wide hourly limit on login mails;
    over it, or for an address the allowlist rejects, nothing is stored or sent. `nonce` is the
    secret set as a cookie on the requesting browser (only its hash is stored)."""
    user = await db.scalar(select(User).where(User.email == email))
    if user is None and not await _may_sign_up(db, settings, email):
        logger.info("Login link not sent: address is not on the signup allowlist")
        return
    if mail_cap is not None and not mail_cap.allow("instance"):
        logger.warning("Login link not sent: the instance-wide hourly mail cap is reached")
        return
    mail_locale = user.locale if user is not None else resolve_locale(locale)
    token = secrets.token_urlsafe(32)
    db.add(
        MagicLinkToken(
            user_id=user.id if user is not None else None,
            email=email,
            token_hash=hash_token(token),
            expires_at=datetime.now(UTC) + MAGIC_LINK_TTL,
            nonce_hash=hash_token(nonce) if nonce else None,
            device_hint=device_hint(user_agent),
        )
    )
    await db.commit()

    # The token sits in the fragment: it never reaches a server or proxy log. The page it opens
    # shows a button, and only the button's POST uses the token (see router `confirm_link`).
    url = f"{settings.public_app_url.rstrip('/')}/login/confirm#token={quote(token)}"
    mail = render_magic_link(url, mail_locale)
    try:
        await get_mailer().send(to=email, subject=mail.subject, text=mail.text, html=mail.html)
    except MailError:
        logger.warning("Sending the login mail failed")


async def request_magic_link_after_answer(
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
    email: str,
    *,
    mail_cap: RateLimiter,
    nonce: str,
    user_agent: str | None,
    locale: str | None,
) -> None:
    """`request_magic_link` as a background task, on its own session: the request's answer has
    already gone out, so its time shows nothing about the address. Never raises. Only the error's
    type is logged: database and mail errors can carry the address."""
    try:
        async with sessionmaker() as db:
            await request_magic_link(
                db,
                settings,
                email,
                mail_cap=mail_cap,
                nonce=nonce,
                user_agent=user_agent,
                locale=locale,
            )
    except Exception as exc:
        logger.error("Login link not sent: %s", type(exc).__name__)


async def _consume(db: AsyncSession, *conditions: ColumnElement[bool]) -> User | None:
    """Atomically use the one unused, unexpired link matching `conditions` and return its user,
    creating the account on first use. No match gives None."""
    now = datetime.now(UTC)
    row = (
        await db.execute(
            update(MagicLinkToken)
            .where(MagicLinkToken.used_at.is_(None), MagicLinkToken.expires_at > now, *conditions)
            .values(used_at=now)
            .returning(MagicLinkToken.user_id, MagicLinkToken.email)
        )
    ).one_or_none()
    if row is None:
        await db.rollback()
        return None
    user_id, email = row
    if user_id is not None:
        user = await db.get(User, user_id)
    elif email is not None:
        user = await get_or_create_user(db, email)
    else:
        user = None
    if user is None:
        await db.rollback()
        return None
    await db.commit()
    return user


@dataclass
class PendingCode:
    code: str
    device_hint: str | None
    requested_at: datetime


async def open_link(
    db: AsyncSession, settings: Settings, token: str, nonce: str | None, *, force: bool
) -> User | PendingCode | None:
    """Open a link. The browser that requested it (matching nonce), `force` and links from before
    device binding sign in by consuming the token. Any other browser does not use the
    link: it gets a fresh code to type on the requesting device. Unknown, used and expired
    tokens give None."""
    token_hash = hash_token(token)
    row = (
        await db.execute(
            select(MagicLinkToken.id, MagicLinkToken.nonce_hash).where(
                MagicLinkToken.token_hash == token_hash,
                MagicLinkToken.used_at.is_(None),
                MagicLinkToken.expires_at > datetime.now(UTC),
            )
        )
    ).one_or_none()
    if row is None:
        return None
    row_id, nonce_hash = row
    same_device = nonce is not None and hmac.compare_digest(hash_token(nonce), nonce_hash or "")
    if nonce_hash is None or force or same_device:
        return await _consume(db, MagicLinkToken.token_hash == token_hash)
    code = f"{secrets.randbelow(10**6):06d}"
    now = datetime.now(UTC)
    updated = (
        await db.execute(
            update(MagicLinkToken)
            .where(
                MagicLinkToken.id == row_id,
                MagicLinkToken.used_at.is_(None),
                MagicLinkToken.expires_at > now,
            )
            .values(
                code_hash=_code_hash(settings, row_id, code),
                code_expires_at=now + CODE_TTL,
                code_attempts=0,
            )
            .returning(MagicLinkToken.device_hint, MagicLinkToken.created_at)
        )
    ).one_or_none()
    if updated is None:
        await db.rollback()
        return None
    await db.commit()
    return PendingCode(code=code, device_hint=updated[0], requested_at=updated[1])


async def verify_code(
    db: AsyncSession, settings: Settings, nonce: str | None, code: str
) -> User | None:
    """Sign in with the 6-digit code shown on the browser that opened the link. Only the browser
    holding the link's nonce can use it. Each try is counted atomically before it is compared and
    the row is burned after CODE_MAX_ATTEMPTS wrong ones. Every failure gives None."""
    if not nonce:
        return None
    now = datetime.now(UTC)
    row_id = await db.scalar(
        select(MagicLinkToken.id)
        .where(
            MagicLinkToken.nonce_hash == hash_token(nonce),
            MagicLinkToken.used_at.is_(None),
            MagicLinkToken.expires_at > now,
            MagicLinkToken.code_hash.is_not(None),
            MagicLinkToken.code_expires_at > now,
            MagicLinkToken.code_attempts < CODE_MAX_ATTEMPTS,
        )
        .order_by(MagicLinkToken.created_at.desc())
        .limit(1)
    )
    if row_id is None:
        return None
    tried = (
        await db.execute(
            update(MagicLinkToken)
            .where(
                MagicLinkToken.id == row_id,
                MagicLinkToken.used_at.is_(None),
                MagicLinkToken.code_attempts < CODE_MAX_ATTEMPTS,
            )
            .values(code_attempts=MagicLinkToken.code_attempts + 1)
            .returning(MagicLinkToken.code_hash, MagicLinkToken.code_attempts)
        )
    ).one_or_none()
    if tried is None:
        await db.rollback()
        return None
    stored, attempts = tried
    if stored is not None and hmac.compare_digest(stored, _code_hash(settings, row_id, code)):
        # Same transaction as the attempt, so a concurrent right guess cannot both succeed.
        return await _consume(
            db,
            MagicLinkToken.id == row_id,
            MagicLinkToken.code_expires_at > datetime.now(UTC),
        )
    if attempts >= CODE_MAX_ATTEMPTS:
        await db.execute(
            update(MagicLinkToken)
            .where(MagicLinkToken.id == row_id, MagicLinkToken.used_at.is_(None))
            .values(used_at=datetime.now(UTC))
        )
    await db.commit()
    return None


async def create_session(db: AsyncSession, user: User, replaces: str | None = None) -> str:
    """Returns the session cookie value (the CSRF token is derived from it). `replaces` is the
    session cookie value the signing-in request itself presented: the live session it names ends
    in the same transaction (its push subscriptions go by cascade), so a device used by someone
    else no longer receives the previous account's notifications. Looked up by hash only, like
    `current_session`; an unknown, expired or empty value changes nothing."""
    token = secrets.token_urlsafe(32)
    now = datetime.now(UTC)
    if replaces:
        await db.execute(
            delete(Session).where(
                Session.session_hash == hash_token(replaces), Session.expires_at > now
            )
        )
    db.add(
        Session(
            user_id=user.id,
            session_hash=hash_token(token),
            expires_at=now + SESSION_TTL,
            last_seen_at=now,
        )
    )
    await db.commit()
    return token


async def delete_session(db: AsyncSession, session: Session) -> None:
    await db.delete(session)
    await db.commit()


async def delete_all_sessions(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Sign the user out everywhere: every session of the account, this one included."""
    await db.execute(delete(Session).where(Session.user_id == user_id))
    await db.commit()


async def update_settings(db: AsyncSession, user: User, changes: dict[str, Any]) -> User:
    """Apply the given setting values to one user. Callers pass only validated fields. A locale
    without locale_auto is an explicit choice and turns following the device language off."""
    if "locale" in changes and "locale_auto" not in changes:
        changes = {**changes, "locale_auto": False}
    for field, value in changes.items():
        setattr(user, field, value)
    await db.commit()
    return user


async def dev_login(db: AsyncSession, email: str, replaces: str | None = None) -> str:
    """Dev only: find or create the user and open a session, skipping the magic link."""
    user = await get_or_create_user(db, email)
    return await create_session(db, user, replaces)
