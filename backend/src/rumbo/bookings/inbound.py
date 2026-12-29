"""Inbound booking emails: route a raw mail to a user by its plus-address token and store it.

The mail is untrusted. This step only parses headers, never HTML or attachments, stores the raw
bytes encrypted and records a `pending` row; extraction (LLM) happens later. Unknown recipients
store nothing: no row, no bytes.
"""

import contextlib
import hashlib
import hmac
import re
import unicodedata
import uuid
from datetime import UTC, datetime
from email.message import Message
from email.parser import BytesParser
from email.policy import default
from email.utils import getaddresses, parsedate_to_datetime
from enum import StrEnum

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings.models import InboundEmail
from rumbo.common.crypto import get_cipher
from rumbo.common.storage import FileStorage
from rumbo.config import Settings

_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
_RECIPIENT_HEADERS = ("To", "Delivered-To", "X-Original-To", "Envelope-To", "Cc")
_MAX_FIELD = 500
_MAX_MESSAGE_ID = 200


def inbound_storage(settings: Settings) -> FileStorage:
    """Raw mails live in their own subdirectory of the storage root, so the purge can sweep
    orphaned blobs there without ever touching attachments or documents."""
    return FileStorage(settings.storage_dir / "inbound_mail")


class IngestOutcome(StrEnum):
    STORED = "stored"
    UNKNOWN_TOKEN = "unknown_token"  # noqa: S105
    DUPLICATE = "duplicate"
    INVALID = "invalid"


def mail_context(email_id: uuid.UUID, key: str) -> bytes:
    """Binds the stored mail to its row and storage key: a swapped file fails authentication."""
    return f"inbound_email:{email_id}:{key}".encode()


def _header(msg: Message, name: str) -> str | None:
    """A header value, or None when decoding it raises (an encoded word that decodes to a lone
    surrogate): one bad header must not make the whole mail invalid."""
    try:
        value = msg.get(name)
        return None if value is None else str(value)
    except Exception:
        return None


def recipient_token(msg: Message, imap_address: str) -> str | None:
    """The plus-tag of the first recipient address that targets our mailbox, or None."""
    local, _, domain = imap_address.partition("@")
    prefix = f"{local.lower()}+"
    values: list[str] = []
    for header in _RECIPIENT_HEADERS:
        with contextlib.suppress(Exception):  # a badly encoded header; the others may still route
            values.extend(str(v) for v in msg.get_all(header, []))
    for _name, addr in getaddresses(values):
        a_local, at, a_domain = addr.rpartition("@")
        if not at or a_domain.lower() != domain.lower() or not a_local.lower().startswith(prefix):
            continue
        tag = a_local[len(prefix) :]
        if _TOKEN_RE.fullmatch(tag):
            return tag
    return None


def _received_at(msg: Message, now: datetime) -> datetime:
    try:
        parsed = parsedate_to_datetime(str(_header(msg, "Date") or ""))
    except TypeError, ValueError:
        return now
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    # A forged far-future Date must not sort ahead of real mail.
    return min(parsed, now)


def _text(value: object) -> str:
    """One line without control characters or lone surrogates: PostgreSQL refuses a NUL (and
    UTF-8 a surrogate), so such a mail could never be stored."""
    spaced = " ".join(str(value or "").split())
    kept = "".join(c for c in spaced if unicodedata.category(c) not in ("Cc", "Cs"))
    return " ".join(kept.split())


def _clean(value: object) -> str:
    return _text(value)[:_MAX_FIELD]


def _message_id(msg: Message, raw: bytes) -> str:
    """Dedupe key, never truncated: the header value, or a sha256 of it when it is too long for
    a sane key; a sha256 of the raw mail when there is no Message-ID."""
    value = _text(_header(msg, "Message-ID"))
    if not value:
        return "sha256:" + hashlib.sha256(raw).hexdigest()
    if len(value) > _MAX_MESSAGE_ID:
        return "sha256-id:" + hashlib.sha256(value.encode()).hexdigest()
    return value


async def _user_for_token(session: AsyncSession, token: str) -> User | None:
    user = await session.scalar(select(User).where(User.inbox_token == token))
    if user is None or not hmac.compare_digest(user.inbox_token.encode(), token.encode()):
        return None
    return user


async def ingest_raw_email(
    sessionmaker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    raw: bytes,
    *,
    imap_address: str,
    now: datetime,
) -> IngestOutcome:
    """Store one raw mail for the user its plus-address names, in its own transaction that is
    committed before this returns (so the caller may mark the mail handled afterwards).

    Idempotent per user, Message-ID and raw-mail hash: a redelivery of the same bytes dedupes,
    a different mail reusing a Message-ID is stored. Never logs the
    token. On any error nothing is committed and the stored blob is deleted, then it re-raises.
    """
    try:
        msg = BytesParser(policy=default).parsebytes(raw, headersonly=True)
        token = recipient_token(msg, imap_address)
        message_id = _message_id(msg, raw)
        content_hash = hashlib.sha256(raw).hexdigest()
        subject, sender = _clean(_header(msg, "Subject")), _clean(_header(msg, "From"))
        received_at = _received_at(msg, now)
    except Exception:  # malformed headers; it will never parse, so the caller drops it
        return IngestOutcome.INVALID
    if token is None:
        return IngestOutcome.UNKNOWN_TOKEN

    async with sessionmaker() as session:
        user = await _user_for_token(session, token)
        if user is None:
            return IngestOutcome.UNKNOWN_TOKEN
        exists = await session.scalar(
            select(InboundEmail.id).where(
                InboundEmail.user_id == user.id,
                InboundEmail.message_id == message_id,
                InboundEmail.content_hash == content_hash,
            )
        )
        if exists is not None:
            return IngestOutcome.DUPLICATE

        email_id = uuid.uuid4()
        key = await storage.put_with(
            lambda k: get_cipher().encrypt_bytes(raw, mail_context(email_id, k))
        )
        try:
            session.add(
                InboundEmail(
                    id=email_id,
                    user_id=user.id,
                    message_id=message_id,
                    content_hash=content_hash,
                    received_at=received_at,
                    subject=subject,
                    sender=sender,
                    raw_object_key=key,
                    status="pending",
                )
            )
            await session.commit()
        except IntegrityError:
            await session.rollback()
            await storage.delete(key)
            return IngestOutcome.DUPLICATE
        except BaseException:
            await session.rollback()
            await storage.delete(key)
            raise
    return IngestOutcome.STORED


async def read_stored_blob(storage: FileStorage, email_id: uuid.UUID, key: str) -> bytes:
    """Decrypt the stored mail or file of an InboundEmail row (bound to its row and key). Raises
    OSError (missing blob), SecretDecryptionError (swapped or damaged blob) or ValueError."""
    blob = await storage.get(key)
    return get_cipher().decrypt_bytes(blob, mail_context(email_id, key))
