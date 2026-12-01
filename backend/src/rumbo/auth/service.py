import logging
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from urllib.parse import quote

from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session, User, new_inbox_token
from rumbo.common.auth import SESSION_TTL, hash_token
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings
from rumbo.integrations.email import MailError, get_mailer, render_magic_link
from rumbo.trips.models import TripInvite

logger = logging.getLogger(__name__)

MAGIC_LINK_TTL = timedelta(minutes=15)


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
    db: AsyncSession, settings: Settings, email: str, *, mail_cap: RateLimiter | None = None
) -> None:
    """Mail a single-use login link. A new address gets no user row yet: the account is created
    when the link is used. Never raises for mail problems and does the same (and answers the
    same) for new, known and not-allowed addresses, so the caller cannot be used to find out
    which addresses have an account. `mail_cap` is the instance-wide hourly limit on login mails;
    over it, or for an address the allowlist rejects, nothing is stored or sent."""
    user = await db.scalar(select(User).where(User.email == email))
    if user is None and not await _may_sign_up(db, settings, email):
        logger.info("Login link not sent: address is not on the signup allowlist")
        return
    if mail_cap is not None and not mail_cap.allow("instance"):
        logger.warning("Login link not sent: the instance-wide hourly mail cap is reached")
        return
    locale = user.locale if user is not None else "en"
    token = secrets.token_urlsafe(32)
    db.add(
        MagicLinkToken(
            user_id=user.id if user is not None else None,
            email=email,
            token_hash=hash_token(token),
            expires_at=datetime.now(UTC) + MAGIC_LINK_TTL,
        )
    )
    await db.commit()

    # The token sits in the fragment: it never reaches a server or proxy log. The page it opens
    # shows a button, and only the button's POST uses the token (see router `confirm_link`).
    url = f"{settings.public_app_url.rstrip('/')}/login/confirm#token={quote(token)}"
    mail = render_magic_link(url, locale)
    try:
        await get_mailer().send(to=email, subject=mail.subject, text=mail.text, html=mail.html)
    except MailError:
        logger.warning("Sending the login mail failed")


async def consume_magic_link(db: AsyncSession, token: str) -> User | None:
    """Atomically use a valid token once and return its user, creating the account on first use.
    Unknown, used and expired tokens all give None."""
    now = datetime.now(UTC)
    row = (
        await db.execute(
            update(MagicLinkToken)
            .where(
                MagicLinkToken.token_hash == hash_token(token),
                MagicLinkToken.used_at.is_(None),
                MagicLinkToken.expires_at > now,
            )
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


async def create_session(db: AsyncSession, user: User) -> str:
    """Returns the session cookie value (the CSRF token is derived from it)."""
    token = secrets.token_urlsafe(32)
    now = datetime.now(UTC)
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


async def update_settings(db: AsyncSession, user: User, changes: dict[str, str]) -> User:
    """Apply the given setting values to one user. Callers pass only validated fields."""
    for field, value in changes.items():
        setattr(user, field, value)
    await db.commit()
    return user


async def dev_login(db: AsyncSession, email: str) -> str:
    """Dev only: find or create the user and open a session, skipping the magic link."""
    user = await get_or_create_user(db, email)
    return await create_session(db, user)
