import logging
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from urllib.parse import quote

from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session, User, new_inbox_token
from rumbo.common.auth import SESSION_TTL, hash_token
from rumbo.config import Settings
from rumbo.integrations.email import MailError, get_mailer, render_magic_link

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


async def request_magic_link(db: AsyncSession, settings: Settings, email: str) -> None:
    """Create the user if needed and mail a single-use login link.

    Never raises for mail problems and behaves the same for new and known users, so the caller
    cannot be used to find out which addresses have an account.
    """
    user = await get_or_create_user(db, email)
    user_id = user.id
    locale = user.locale
    token = secrets.token_urlsafe(32)
    db.add(
        MagicLinkToken(
            user_id=user_id,
            token_hash=hash_token(token),
            expires_at=datetime.now(UTC) + MAGIC_LINK_TTL,
        )
    )
    await db.commit()

    url = f"{settings.public_app_url.rstrip('/')}/api/auth/verify?token={quote(token)}"
    mail = render_magic_link(url, locale)
    try:
        await get_mailer().send(to=email, subject=mail.subject, text=mail.text, html=mail.html)
    except MailError:
        logger.warning("Sending the login mail failed")


async def consume_magic_link(db: AsyncSession, token: str) -> User | None:
    """Atomically use a valid token once. Unknown, used and expired tokens all give None."""
    now = datetime.now(UTC)
    user_id = await db.scalar(
        update(MagicLinkToken)
        .where(
            MagicLinkToken.token_hash == hash_token(token),
            MagicLinkToken.used_at.is_(None),
            MagicLinkToken.expires_at > now,
        )
        .values(used_at=now)
        .returning(MagicLinkToken.user_id)
    )
    if user_id is None:
        await db.rollback()
        return None
    await db.commit()
    return await db.get(User, user_id)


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
