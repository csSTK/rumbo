import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.documents.models import Document
from rumbo.integrations.email import MailError
from rumbo.jobs.document_reminders import JOB, REMINDER_DAYS, send_document_reminders
from rumbo.jobs.registry import JOBS

NOW = datetime(2026, 11, 9, 12, tzinfo=UTC)
TODAY = NOW.date()
DAY = timedelta(days=1)


class FakeMailer:
    def __init__(self) -> None:
        self.sent: list[dict[str, str]] = []
        self.fail = False

    async def send(self, *, to: str, subject: str, text: str, html: str) -> None:
        if self.fail:
            raise MailError("boom")
        self.sent.append({"to": to, "subject": subject, "text": text, "html": html})


@pytest.fixture
def mailer(monkeypatch: pytest.MonkeyPatch) -> FakeMailer:
    fake = FakeMailer()
    monkeypatch.setattr("rumbo.jobs.document_reminders.get_mailer", lambda: fake)
    return fake


_counter = 0


async def _doc(
    maker: async_sessionmaker[AsyncSession],
    expires_on: date | None,
    *,
    locale: str = "en",
    title: str = "Passport X1234567",
    sent: list[int] | None = None,
    kind: str = "passport",
) -> Document:
    global _counter
    _counter += 1
    user = User(email=f"inb-doc{_counter}-{uuid.uuid4().hex[:6]}@example.com", locale=locale)
    doc = Document(
        user_id=uuid.uuid4(),
        kind=kind,
        title=title,
        expires_on=expires_on,
        storage_key=f"k/{_counter}",
        content_type="application/pdf",
        size=1,
        reminders_sent=sent or [],
    )
    async with maker() as db:
        db.add(user)
        await db.flush()
        doc.user_id = user.id
        db.add(doc)
        await db.commit()
    return doc


async def _sent(maker: async_sessionmaker[AsyncSession], doc: Document) -> list[int]:
    async with maker() as db:
        fresh = await db.get(Document, doc.id)
        assert fresh is not None
        return list(fresh.reminders_sent)


def test_job_is_daily_and_registered() -> None:
    assert REMINDER_DAYS == (90, 30, 7)
    assert JOB.name == "document_reminders"
    assert JOB.interval_seconds == 24 * 60 * 60
    assert "document_reminders" in {job.name for job in JOBS}


async def test_no_mail_before_the_first_threshold(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    await _doc(maker, TODAY + 91 * DAY)
    assert await send_document_reminders(maker, NOW) == 0
    assert mailer.sent == []


async def test_each_threshold_is_sent_once(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    doc = await _doc(maker, TODAY + 90 * DAY)
    assert await send_document_reminders(maker, NOW) == 1
    assert await _sent(maker, doc) == [90]
    assert await send_document_reminders(maker, NOW) == 0
    assert await send_document_reminders(maker, NOW + 59 * DAY) == 0  # 31 days left
    assert await send_document_reminders(maker, NOW + 60 * DAY) == 1  # 30 days left
    assert await send_document_reminders(maker, NOW + 83 * DAY) == 1  # 7 days left
    assert await send_document_reminders(maker, NOW + 84 * DAY) == 0
    assert len(mailer.sent) == 3
    assert sorted(await _sent(maker, doc)) == [7, 30, 90]


async def test_only_nearest_threshold_is_sent_and_passed_ones_marked(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    doc = await _doc(maker, TODAY + 5 * DAY)
    assert await send_document_reminders(maker, NOW) == 1
    assert len(mailer.sent) == 1
    assert sorted(await _sent(maker, doc)) == [7, 30, 90]
    assert await send_document_reminders(maker, NOW) == 0


async def test_no_mail_after_expiry_or_without_date(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    await _doc(maker, TODAY - DAY)
    await _doc(maker, None)
    assert await send_document_reminders(maker, NOW) == 0
    assert mailer.sent == []


async def test_mail_on_the_expiry_day_itself(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    await _doc(maker, TODAY)
    assert await send_document_reminders(maker, NOW) == 1


async def test_locale_is_respected_with_english_fallback(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    await _doc(maker, TODAY + 7 * DAY, locale="de")
    await _doc(maker, TODAY + 7 * DAY, locale="xx")
    await send_document_reminders(maker, NOW)
    subjects = sorted(m["subject"] for m in mailer.sent)
    assert any("läuft" in s or "Dokument" in s for s in subjects)
    de = next(m for m in mailer.sent if "Dokument" in m["subject"])
    en = next(m for m in mailer.sent if "Dokument" not in m["subject"])
    assert "Reisepass" in de["text"]
    assert "Passport" in en["text"] or "passport" in en["text"]


async def test_mail_contains_no_title_or_number(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    await _doc(maker, TODAY + 7 * DAY, title="X1234567 secret.pdf")
    await send_document_reminders(maker, NOW)
    mail = mailer.sent[0]
    for part in (mail["subject"], mail["text"], mail["html"]):
        assert "X1234567" not in part
        assert "secret" not in part
    assert mail["to"].endswith("@example.com")


async def test_mail_failure_is_retried_next_run(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    doc = await _doc(maker, TODAY + 30 * DAY)
    mailer.fail = True
    assert await send_document_reminders(maker, NOW) == 0
    assert await _sent(maker, doc) == []
    mailer.fail = False
    assert await send_document_reminders(maker, NOW + DAY) == 1
    assert len(mailer.sent) == 1
    assert sorted(await _sent(maker, doc)) == [30, 90]


async def _email(maker: async_sessionmaker[AsyncSession], doc: Document) -> str:
    async with maker() as db:
        user = await db.get(User, doc.user_id)
        assert user is not None
        return user.email


async def test_failure_of_one_document_does_not_block_others(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    failing = await _doc(maker, TODAY + 7 * DAY)
    other = await _doc(maker, TODAY + 7 * DAY)
    # Row order is not fixed, so the mail to the failing document's owner is the one that fails.
    failing_email = await _email(maker, failing)

    original = mailer.send

    async def flaky(**kwargs: str) -> None:
        if kwargs["to"] == failing_email:
            raise MailError("boom")
        await original(**kwargs)

    mailer.send = flaky  # type: ignore[method-assign]
    assert await send_document_reminders(maker, NOW) == 1
    assert await _sent(maker, failing) == []
    assert sorted(await _sent(maker, other)) == [7, 30, 90]


async def test_unexpected_error_on_second_document_keeps_first_mark(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    first = await _doc(maker, TODAY + 7 * DAY)
    second = await _doc(maker, TODAY + 7 * DAY)
    original = mailer.send
    calls = 0

    async def crashing(**kwargs: str) -> None:
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("unexpected")
        await original(**kwargs)

    mailer.send = crashing  # type: ignore[method-assign]
    sent_count = await send_document_reminders(maker, NOW)
    assert sent_count == 1
    marked = [d for d in (first, second) if await _sent(maker, d)]
    assert len(marked) == 1
    assert len(mailer.sent) == 1
    # The next run must not re-send the already marked document.
    mailer.send = original  # type: ignore[method-assign]
    assert await send_document_reminders(maker, NOW) == 1
    assert len(mailer.sent) == 2


async def _notes(maker: async_sessionmaker[AsyncSession]) -> list:  # type: ignore[type-arg]
    from rumbo.notifications.models import Notification

    async with maker() as db:
        return list(
            (
                await db.scalars(
                    select(Notification)
                    .join(User, User.id == Notification.user_id)
                    .where(Notification.kind == "document_expiring", User.email.like("inb-doc%"))
                )
            ).all()
        )


async def test_reminder_creates_one_notification_with_kind_and_date_only(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    doc = await _doc(maker, TODAY + 30 * DAY)
    assert await send_document_reminders(maker, NOW) == 1
    assert len(mailer.sent) == 1  # the mail still goes out
    (note,) = await _notes(maker)
    assert note.user_id == doc.user_id and note.trip_id is None
    assert note.payload == {
        "kind": "passport",
        "date": (TODAY + 30 * DAY).isoformat(),
        "url": "/documents",
    }
    assert "X1234567" not in str(note.payload)
    assert await send_document_reminders(maker, NOW) == 0  # once per threshold
    assert len(await _notes(maker)) == 1


async def test_failed_mail_creates_no_notification_and_the_retry_creates_exactly_one(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    await _doc(maker, TODAY + 7 * DAY)
    mailer.fail = True
    assert await send_document_reminders(maker, NOW) == 0
    assert await _notes(maker) == []
    mailer.fail = False
    assert await send_document_reminders(maker, NOW) == 1
    assert len(await _notes(maker)) == 1
    assert await send_document_reminders(maker, NOW) == 0
    assert len(await _notes(maker)) == 1


async def test_persist_failure_on_second_document_keeps_first_mark(
    maker: async_sessionmaker[AsyncSession],
    mailer: FakeMailer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = await _doc(maker, TODAY + 7 * DAY)
    second = await _doc(maker, TODAY + 7 * DAY)
    from rumbo.notifications.service import create_notification

    calls = 0

    def failing(*args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("persist failed")
        return create_notification(*args, **kwargs)

    monkeypatch.setattr("rumbo.jobs.document_reminders.create_notification", failing)
    assert await send_document_reminders(maker, NOW) == 1
    assert len(mailer.sent) == 2  # both mails went out
    states = [await _sent(maker, first), await _sent(maker, second)]
    assert sorted(states) == [[], [90, 30, 7]]
    # Next run: only the document whose mark failed is mailed again.
    monkeypatch.undo()
    monkeypatch.setattr("rumbo.jobs.document_reminders.get_mailer", lambda: mailer)
    assert await send_document_reminders(maker, NOW) == 1
    assert len(mailer.sent) == 3


async def test_french_user_gets_french_mail(
    maker: async_sessionmaker[AsyncSession], mailer: FakeMailer
) -> None:
    await _doc(maker, TODAY + 7 * DAY, locale="fr")
    await send_document_reminders(maker, NOW)
    mail = mailer.sent[0]
    assert "passeport" in mail["text"]
    assert "expire" in mail["subject"]
    assert (TODAY + 7 * DAY).strftime("%d/%m/%Y") in mail["text"]
