import hashlib
import uuid
from datetime import UTC, datetime
from email.message import EmailMessage
from email.parser import BytesParser
from email.policy import default

import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings.inbound import IngestOutcome, ingest_raw_email, recipient_token
from rumbo.bookings.models import InboundEmail
from rumbo.common.crypto import SecretDecryptionError, get_cipher
from rumbo.common.storage import FileStorage
from tests.bookings.conftest import make_inbox_user, stored_files

NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)
ADDRESS = "trips@example.com"


def make_mail(
    to: str | None = None,
    *,
    message_id: str | None = "<m1@mail.example>",
    subject: str = "Your booking",
    sender: str = "Hotel <noreply@hotel.example>",
    extra: dict[str, str] | None = None,
) -> bytes:
    msg = EmailMessage()
    if to:
        msg["To"] = to
    msg["From"] = sender
    msg["Subject"] = subject
    msg["Date"] = "Mon, 09 Nov 2026 10:00:00 +0000"
    if message_id:
        msg["Message-ID"] = message_id
    for k, v in (extra or {}).items():
        msg[k] = v
    msg.set_content("Reservation confirmed")
    return bytes(msg)


async def rows(maker: async_sessionmaker[AsyncSession], user: User) -> list[InboundEmail]:
    async with maker() as s:
        result = await s.execute(select(InboundEmail).where(InboundEmail.user_id == user.id))
        return list(result.scalars())


async def total(maker: async_sessionmaker[AsyncSession]) -> int:
    async with maker() as s:
        return int(await s.scalar(select(func.count()).select_from(InboundEmail)) or 0)


def parse(raw: bytes):  # type: ignore[no-untyped-def]
    return BytesParser(policy=default).parsebytes(raw)


def test_token_from_the_to_header() -> None:
    msg = parse(make_mail("Trips <trips+abc_DEF-123@example.com>"))
    assert recipient_token(msg, ADDRESS) == "abc_DEF-123"


def test_token_from_delivered_to_and_x_original_to_when_to_differs() -> None:
    raw = make_mail("someone@else.example", extra={"Delivered-To": "trips+tok1@example.com"})
    assert recipient_token(parse(raw), ADDRESS) == "tok1"
    raw = make_mail("list@else.example", extra={"X-Original-To": "trips+tok2@EXAMPLE.com"})
    assert recipient_token(parse(raw), ADDRESS) == "tok2"


@pytest.mark.parametrize(
    "to",
    [
        "trips@example.com",  # no tag
        "trips+@example.com",  # empty tag
        "other+tok@example.com",  # other mailbox
        "trips+tok@evil.example",  # other domain
        "trips+a b@example.com",
        "trips+" + "x" * 65 + "@example.com",  # longer than a token can be
    ],
)
def test_no_token_for_foreign_or_malformed_recipients(to: str) -> None:
    assert recipient_token(parse(make_mail(to)), ADDRESS) is None


def test_no_token_without_recipients() -> None:
    assert recipient_token(parse(make_mail(None)), ADDRESS) is None


async def test_stores_encrypted_raw_mail_and_creates_a_pending_row(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    raw = make_mail(f"trips+{user.inbox_token}@example.com")
    outcome = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert outcome is IngestOutcome.STORED
    (row,) = await rows(maker, user)
    assert row.user_id == user.id
    assert row.status == "pending"
    assert row.subject == "Your booking"
    assert "noreply@hotel.example" in row.sender
    assert row.received_at.year == 2026
    assert row.message_id == "<m1@mail.example>"
    # Ciphertext on disk, never the plaintext; bound to the row id and the storage key.
    files = stored_files(storage)
    assert len(files) == 1
    blob = files[0].read_bytes()
    assert b"Reservation confirmed" not in blob
    assert files[0].name == row.raw_object_key
    ctx = f"inbound_email:{row.id}:{row.raw_object_key}".encode()
    assert get_cipher().decrypt_bytes(blob, ctx) == raw
    with pytest.raises(SecretDecryptionError):
        get_cipher().decrypt_bytes(blob, f"inbound_email:{uuid.uuid4()}:x".encode())


async def test_unknown_token_stores_nothing(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    await make_inbox_user(maker)
    raw = make_mail("trips+nope-nope-nope@example.com")
    before = await total(maker)
    outcome = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert outcome is IngestOutcome.UNKNOWN_TOKEN
    assert await total(maker) == before
    assert stored_files(storage) == []


async def test_no_token_stores_nothing(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    await make_inbox_user(maker)
    outcome = await ingest_raw_email(
        maker, storage, make_mail("trips@example.com"), imap_address=ADDRESS, now=NOW
    )
    assert outcome is IngestOutcome.UNKNOWN_TOKEN
    assert stored_files(storage) == []


async def test_same_message_id_for_the_same_user_is_a_duplicate(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    raw = make_mail(f"trips+{user.inbox_token}@example.com")
    assert (
        await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.STORED
    )
    assert (
        await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.DUPLICATE
    )
    assert len(await rows(maker, user)) == 1
    assert len(stored_files(storage)) == 1


async def test_same_message_id_for_another_user_is_not_a_duplicate(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    a, b = await make_inbox_user(maker), await make_inbox_user(maker)
    for u in (a, b):
        raw = make_mail(f"trips+{u.inbox_token}@example.com")
        assert (
            await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
            is IngestOutcome.STORED
        )


async def test_same_message_id_with_different_content_is_stored_not_dropped(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    """A token holder pre-sending a forged mail with the expected Message-ID must not suppress
    the real confirmation."""
    user = await make_inbox_user(maker)
    to = f"trips+{user.inbox_token}@example.com"
    forged = make_mail(to, subject="forged")
    real = make_mail(to, subject="real")
    assert (
        await ingest_raw_email(maker, storage, forged, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.STORED
    )
    assert (
        await ingest_raw_email(maker, storage, real, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.STORED
    )
    assert (
        await ingest_raw_email(maker, storage, real, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.DUPLICATE
    )
    assert len(await rows(maker, user)) == 2


async def test_mail_without_message_id_dedupes_by_content_hash(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    raw = make_mail(f"trips+{user.inbox_token}@example.com", message_id=None)
    await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    again = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert again is IngestOutcome.DUPLICATE
    (row,) = await rows(maker, user)
    assert row.message_id == "sha256:" + hashlib.sha256(raw).hexdigest()


async def test_unique_message_id_per_user_is_enforced_by_the_database(
    db_session: AsyncSession,
) -> None:
    user = User(email=f"inb-{uuid.uuid4().hex[:8]}@example.com")
    db_session.add(user)
    await db_session.flush()

    def row() -> InboundEmail:
        return InboundEmail(
            user_id=user.id,
            received_at=NOW,
            raw_object_key="k",
            message_id="<dup@x>",
            content_hash="h",
        )

    db_session.add(row())
    await db_session.flush()
    db_session.add(row())
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_unparseable_garbage_is_dropped(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    outcome = await ingest_raw_email(
        maker, storage, b"\x00\xff not a mail", imap_address=ADDRESS, now=NOW
    )
    assert outcome is IngestOutcome.UNKNOWN_TOKEN  # no recipient, nothing stored
    assert stored_files(storage) == []


async def test_long_message_ids_sharing_a_prefix_do_not_collide(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    prefix = "<" + "a" * 600
    for suffix in ("1@x>", "2@x>"):
        raw = make_mail(f"trips+{user.inbox_token}@example.com", message_id=prefix + suffix)
        assert (
            await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
            is IngestOutcome.STORED
        )
    ids = {r.message_id for r in await rows(maker, user)}
    assert len(ids) == 2 and all(i.startswith("sha256-id:") for i in ids)


async def test_malformed_headers_are_dropped_not_raised(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await make_inbox_user(maker)
    raw = make_mail(f"trips+{user.inbox_token}@example.com")

    def boom(*_a: object, **_k: object) -> str:
        raise ValueError("malformed header")

    monkeypatch.setattr("rumbo.bookings.inbound._clean", boom)
    outcome = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert outcome is IngestOutcome.INVALID
    assert await rows(maker, user) == []
    assert stored_files(storage) == []


async def test_commit_failure_rolls_back_and_deletes_the_blob(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await make_inbox_user(maker)
    raw = make_mail(f"trips+{user.inbox_token}@example.com")

    async def failing_commit(self: AsyncSession) -> None:
        raise RuntimeError("commit failed")

    monkeypatch.setattr(AsyncSession, "commit", failing_commit)
    with pytest.raises(RuntimeError):
        await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    monkeypatch.undo()
    assert await rows(maker, user) == []
    assert stored_files(storage) == []


async def test_rotated_token_no_longer_routes_and_the_new_one_does(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    from rumbo.auth.service import rotate_inbox_token

    user = await make_inbox_user(maker)
    other = await make_inbox_user(maker)
    old = user.inbox_token
    async with maker() as s:
        new = await rotate_inbox_token(s, user.id)
        await s.commit()
    assert new != old
    stale = make_mail(f"trips+{old}@example.com", message_id="<old@mail.example>")
    assert (
        await ingest_raw_email(maker, storage, stale, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.UNKNOWN_TOKEN
    )
    assert await rows(maker, user) == []
    fresh = make_mail(f"trips+{new}@example.com", message_id="<new@mail.example>")
    assert (
        await ingest_raw_email(maker, storage, fresh, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.STORED
    )
    ok = make_mail(f"trips+{other.inbox_token}@example.com", message_id="<o@mail.example>")
    assert (
        await ingest_raw_email(maker, storage, ok, imap_address=ADDRESS, now=NOW)
        is IngestOutcome.STORED
    )


def nul_mail(to: str, *, message_id: str = "<a\x00b@x>", body: str = "Reservation") -> bytes:
    """Encoded and raw control characters in subject, sender and Message-ID."""
    return (
        f"To: {to}\n"
        "Subject: =?utf-8?q?Hotel=00X=07=7F?=\n"
        "From: =?utf-8?q?Ho=00tel?= <a\x00b@hotel.example>\n"
        f"Message-ID: {message_id}\n"
        f"\n{body}\n"
    ).encode()


async def test_control_characters_are_removed_before_storing(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    raw = nul_mail(f"trips+{user.inbox_token}@example.com")
    outcome = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert outcome is IngestOutcome.STORED
    (row,) = await rows(maker, user)
    assert row.subject == "HotelX"
    assert row.sender == "Hotel <ab@hotel.example>"
    assert row.message_id == "<ab@x>"


async def test_message_ids_equal_after_cleaning_do_not_swallow_each_other(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    to = f"trips+{user.inbox_token}@example.com"
    for raw in (nul_mail(to), nul_mail(to, message_id="<ab@x>")):
        assert (
            await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
            is IngestOutcome.STORED
        )
    assert [r.message_id for r in await rows(maker, user)] == ["<ab@x>", "<ab@x>"]


async def test_message_id_of_only_control_characters_falls_back_to_the_mail_hash(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    raw = nul_mail(f"trips+{user.inbox_token}@example.com", message_id="\x00\x01")
    await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    (row,) = await rows(maker, user)
    assert row.message_id == "sha256:" + hashlib.sha256(raw).hexdigest()


@pytest.mark.parametrize("charset", ["utf-7", "raw-unicode-escape"])
async def test_mail_with_a_surrogate_in_a_header_is_stored(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage, charset: str
) -> None:
    user = await make_inbox_user(maker)
    bad = "+2AA-" if charset == "utf-7" else "\\ud800"
    raw = (
        f"To: trips+{user.inbox_token}@example.com\n"
        f"Subject: =?{charset}?q?{bad}?=\n"
        f"From: =?{charset}?q?{bad}?= <a@hotel.example>\n"
        f"Message-ID: =?{charset}?q?{bad}?=\n"
        "\nReservation\n"
    ).encode()
    outcome = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert outcome is IngestOutcome.STORED
    (row,) = await rows(maker, user)
    assert row.subject == ""
    assert row.message_id.startswith("sha256:")


def broken_to_mail(token: str | None, *, cc: str | None = None) -> bytes:
    lines = ["To: =?utf-7?q?+2AA-?= <a@b.example>"]
    if cc:
        lines.append(f"Cc: trips+{cc}@example.com")
    lines += ["Message-ID: <bt@x>", "", "Reservation", ""]
    return "\n".join(lines).encode()


async def test_broken_to_header_still_routes_through_cc(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    raw = broken_to_mail(None, cc=user.inbox_token)
    outcome = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert outcome is IngestOutcome.STORED
    assert len(await rows(maker, user)) == 1


async def test_broken_to_header_without_other_token_is_unknown(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    await make_inbox_user(maker)
    outcome = await ingest_raw_email(
        maker, storage, broken_to_mail(None), imap_address=ADDRESS, now=NOW
    )
    assert outcome is IngestOutcome.UNKNOWN_TOKEN
    assert await total(maker) == 0
    assert stored_files(storage) == []
