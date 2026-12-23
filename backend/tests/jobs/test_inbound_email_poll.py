from datetime import UTC, datetime
from email.message import EmailMessage

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings.models import InboundEmail
from rumbo.common.storage import FileStorage
from rumbo.config import Settings, get_settings
from rumbo.integrations.email.imap import ImapError, MessageRef
from rumbo.jobs.inbound_email_poll import JOB, poll_inbound_email
from rumbo.jobs.registry import JOBS
from rumbo.jobs.runner import run_job
from tests.bookings.conftest import make_inbox_user, stored_files

NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)


class FakeMailbox:
    def __init__(self, messages: dict[str, bytes]) -> None:
        self.messages = messages
        self.seen: set[str] = set()
        self.fetched: list[str] = []
        self.fail_fetch: set[str] = set()
        self.size_override: dict[str, int] = {}

    async def __aenter__(self) -> FakeMailbox:
        return self

    async def __aexit__(self, *exc: object) -> None:
        return None

    async def list_unseen(self) -> list[MessageRef]:
        return [
            MessageRef(uid=u, size=self.size_override.get(u, len(raw)))
            for u, raw in self.messages.items()
            if u not in self.seen
        ]

    async def fetch_raw(self, uid: str) -> bytes:
        self.fetched.append(uid)
        if uid in self.fail_fetch:
            raise ImapError("boom")
        return self.messages[uid]

    async def mark_seen(self, uid: str) -> None:
        self.seen.add(uid)


def mail(token: str, message_id: str, body: str = "Reservation confirmed") -> bytes:
    msg = EmailMessage()
    msg["To"] = f"trips+{token}@example.com"
    msg["From"] = "hotel@example.com"
    msg["Subject"] = "Booking"
    msg["Message-ID"] = message_id
    msg.set_content(body)
    return bytes(msg)


@pytest.fixture
def setup(
    monkeypatch: pytest.MonkeyPatch,
    storage: FileStorage,
    maker: async_sessionmaker[AsyncSession],
) -> dict[str, FakeMailbox]:
    box = {"box": FakeMailbox({})}
    settings = Settings(
        IMAP_ADDRESS="trips@example.com",
        IMAP_HOST="imap.example.com",
        IMAP_USER="bot",
        IMAP_PASSWORD="pw",  # noqa: S106
        IMAP_MAX_BYTES=1000,
    )  # type: ignore[call-arg]
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.get_settings", lambda: settings)
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.get_mailbox", lambda s: box["box"])
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.get_sessionmaker", lambda: maker)
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.get_storage", lambda s: storage)
    # The job remembers failed mails in memory; every test starts like a fresh worker.
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll._failed", {}, raising=False)
    return box


async def rows(maker: async_sessionmaker[AsyncSession], user: User) -> list[InboundEmail]:
    async with maker() as s:
        result = await s.execute(select(InboundEmail).where(InboundEmail.user_id == user.id))
        return list(result.scalars())


async def total(maker: async_sessionmaker[AsyncSession]) -> int:
    async with maker() as s:
        return int(await s.scalar(select(func.count()).select_from(InboundEmail)) or 0)


def test_job_is_registered_and_polls_every_minute() -> None:
    assert JOB.name == "inbound_email_poll"
    assert JOB.interval_seconds == 60
    assert "inbound_email_poll" in {j.name for j in JOBS}


async def test_happy_path_stores_encrypted_and_creates_pending_row(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
) -> None:
    user = await make_inbox_user(maker)
    setup["box"].messages = {"5": mail(user.inbox_token, "<a@x>")}
    assert await poll_inbound_email(db_session, NOW) == 1
    (row,) = await rows(maker, user)
    assert row.status == "pending" and row.user_id == user.id
    files = stored_files(storage)
    assert len(files) == 1
    assert b"Reservation confirmed" not in files[0].read_bytes()
    assert setup["box"].seen == {"5"}


async def test_unknown_token_is_dropped_without_row_or_bytes(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
) -> None:
    setup["box"].messages = {"1": mail("unknown-token-value", "<a@x>")}
    before = await total(maker)
    assert await poll_inbound_email(db_session, NOW) == 0
    assert await total(maker) == before
    assert stored_files(storage) == []
    assert setup["box"].seen == {"1"}  # dropped, not retried forever


async def test_oversized_mail_is_dropped_without_downloading_it(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
) -> None:
    user = await make_inbox_user(maker)
    setup["box"].messages = {"1": mail(user.inbox_token, "<big@x>", body="x" * 5000)}
    assert await poll_inbound_email(db_session, NOW) == 0
    assert setup["box"].fetched == []
    assert await rows(maker, user) == []
    assert stored_files(storage) == []
    assert setup["box"].seen == {"1"}


async def test_body_larger_than_announced_size_is_still_dropped(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
) -> None:
    user = await make_inbox_user(maker)
    setup["box"].messages = {"1": mail(user.inbox_token, "<lie@x>", body="x" * 5000)}
    setup["box"].size_override = {"1": 10}
    assert await poll_inbound_email(db_session, NOW) == 0
    assert await rows(maker, user) == []
    assert stored_files(storage) == []


async def test_duplicate_message_is_not_created_twice(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
) -> None:
    user = await make_inbox_user(maker)
    raw = mail(user.inbox_token, "<dup@x>")
    setup["box"].messages = {"1": raw}
    assert await poll_inbound_email(db_session, NOW) == 1
    # Crash after storing but before \Seen: the same mail shows up again (new UID).
    setup["box"].seen.clear()
    setup["box"].messages = {"2": raw}
    assert await poll_inbound_email(db_session, NOW) == 0
    assert len(await rows(maker, user)) == 1
    assert len(stored_files(storage)) == 1
    assert setup["box"].seen == {"2"}


async def test_fetch_failure_leaves_the_mail_unseen_and_does_not_stop_the_run(
    db_session: AsyncSession, maker: async_sessionmaker[AsyncSession], setup: dict[str, FakeMailbox]
) -> None:
    user = await make_inbox_user(maker)
    setup["box"].messages = {
        "1": mail(user.inbox_token, "<a@x>"),
        "2": mail(user.inbox_token, "<b@x>"),
    }
    setup["box"].fail_fetch = {"1"}
    assert await poll_inbound_email(db_session, NOW) == 1
    assert setup["box"].seen == {"2"}


async def test_not_configured_is_a_no_op(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    get_settings.cache_clear()
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.get_settings", lambda: Settings())  # type: ignore[call-arg]
    assert await poll_inbound_email(db_session, NOW) == 0


async def test_caps_messages_per_run(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.MAX_PER_RUN", 2)
    user = await make_inbox_user(maker)
    setup["box"].messages = {str(i): mail(user.inbox_token, f"<{i}@x>") for i in range(1, 5)}
    assert await poll_inbound_email(db_session, NOW) == 2
    assert await poll_inbound_email(db_session, NOW) == 2


async def test_later_failure_keeps_earlier_mail_stored_and_seen_and_leaves_failed_one_unseen(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await make_inbox_user(maker)
    setup["box"].messages = {
        "1": mail(user.inbox_token, "<one@x>"),
        "2": mail(user.inbox_token, "<two@x>", body="boom"),
        "3": mail(user.inbox_token, "<three@x>"),
    }
    real = AsyncSession.commit

    async def commit(self: AsyncSession) -> None:
        if any(isinstance(o, InboundEmail) and o.message_id == "<two@x>" for o in self.new):
            raise RuntimeError("commit failed")
        await real(self)

    monkeypatch.setattr(AsyncSession, "commit", commit)
    assert await poll_inbound_email(db_session, NOW) == 2
    monkeypatch.undo()
    assert {r.message_id for r in await rows(maker, user)} == {"<one@x>", "<three@x>"}
    assert setup["box"].seen == {"1", "3"}  # mail 2: no row, no blob, still unseen
    assert len(stored_files(storage)) == 2


async def test_non_imap_error_in_ingest_does_not_abort_the_run(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await make_inbox_user(maker)
    setup["box"].messages = {
        "1": mail(user.inbox_token, "<one@x>"),
        "2": mail(user.inbox_token, "<two@x>"),
    }
    real = storage.put_with
    calls = 0

    async def flaky(make_blob):  # type: ignore[no-untyped-def]
        nonlocal calls
        calls += 1
        if calls == 2:
            raise OSError("disk full")
        return await real(make_blob)

    monkeypatch.setattr(storage, "put_with", flaky)
    assert await poll_inbound_email(db_session, NOW) == 1
    assert setup["box"].seen == {"1"}
    assert len(await rows(maker, user)) == 1


async def test_run_job_commits_each_mail_before_seen_even_if_the_run_later_fails(
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    storage: FileStorage,
) -> None:
    user = await make_inbox_user(maker)
    box = setup["box"]
    box.messages = {"1": mail(user.inbox_token, "<one@x>")}
    real_mark = box.mark_seen

    async def mark_then_die(uid: str) -> None:
        await real_mark(uid)
        raise ImapError("connection lost after the first mail")

    box.mark_seen = mark_then_die  # type: ignore[method-assign]
    assert await run_job(JOB, maker, lambda: NOW) is True
    # The outer job transaction commits nothing of its own; the mail was committed on its own.
    assert len(await rows(maker, user)) == 1
    assert box.seen == {"1"}
    assert len(stored_files(storage)) == 1


async def test_run_job_with_a_crash_keeps_committed_mails(
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await make_inbox_user(maker)
    box = setup["box"]
    box.messages = {"1": mail(user.inbox_token, "<one@x>"), "2": mail(user.inbox_token, "<two@x>")}
    real_fetch = box.fetch_raw

    async def crash_on_second(uid: str) -> bytes:
        if uid == "2":
            raise KeyboardInterrupt  # a non-Exception failure: the worker is going down
        return await real_fetch(uid)

    box.fetch_raw = crash_on_second  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        await run_job(JOB, maker, lambda: NOW)
    assert len(await rows(maker, user)) == 1
    assert box.seen == {"1"}


def fail_commits_for(monkeypatch: pytest.MonkeyPatch, prefix: str) -> None:
    """The database refuses every row whose Message-ID starts with `prefix`."""
    real = AsyncSession.commit

    async def commit(self: AsyncSession) -> None:
        if any(isinstance(o, InboundEmail) and o.message_id.startswith(prefix) for o in self.new):
            raise RuntimeError("refused")
        await real(self)

    monkeypatch.setattr(AsyncSession, "commit", commit)


async def test_fifty_permanently_failing_mails_do_not_stop_mail_51(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await make_inbox_user(maker)
    box = setup["box"]
    box.messages = {str(i): mail(user.inbox_token, f"<bad{i}@x>") for i in range(1, 51)}
    box.messages["51"] = mail(user.inbox_token, "<good@x>")
    fail_commits_for(monkeypatch, "<bad")
    assert await poll_inbound_email(db_session, NOW) == 0
    assert await poll_inbound_email(db_session, NOW) == 1
    assert box.seen == {"51"}  # the failing mails stay unread in the mailbox

    # A restarted worker has forgotten them, and still gets past them.
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll._failed", {})
    box.messages["52"] = mail(user.inbox_token, "<later@x>")
    assert await poll_inbound_email(db_session, NOW) == 0
    assert await poll_inbound_email(db_session, NOW) == 1
    assert box.seen == {"51", "52"}


async def test_a_mail_that_failed_transiently_is_not_lost_behind_failing_mails(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.MAX_PER_RUN", 2)
    user = await make_inbox_user(maker)
    box = setup["box"]
    box.messages = {str(i): mail(user.inbox_token, f"<bad{i}@x>") for i in range(1, 5)}
    box.messages["5"] = mail(user.inbox_token, "<good@x>")
    with monkeypatch.context() as down:
        fail_commits_for(down, "<")  # database down: every mail fails once
        for _ in range(3):
            assert await poll_inbound_email(db_session, NOW) == 0
    assert box.seen == set()
    fail_commits_for(monkeypatch, "<bad")
    stored = [await poll_inbound_email(db_session, NOW) for _ in range(3)]
    assert sum(stored) == 1
    assert box.seen == {"5"}


async def test_forgets_failed_mails_that_left_the_mailbox(
    db_session: AsyncSession,
    maker: async_sessionmaker[AsyncSession],
    setup: dict[str, FakeMailbox],
) -> None:
    from rumbo.jobs import inbound_email_poll

    user = await make_inbox_user(maker)
    box = setup["box"]
    box.messages = {"1": mail(user.inbox_token, "<a@x>")}
    box.fail_fetch = {"1"}
    await poll_inbound_email(db_session, NOW)
    assert list(inbound_email_poll._failed) == ["1"]
    box.messages = {}
    await poll_inbound_email(db_session, NOW)
    assert not inbound_email_poll._failed
