from datetime import UTC, date, datetime

import pytest

from rumbo.config import Settings
from rumbo.integrations.email.imap import ImapError
from rumbo.jobs.inbound_mailbox_cleanup import JOB, cleanup_inbound_mailbox
from rumbo.jobs.registry import JOBS

NOW = datetime(2026, 11, 20, 12, tzinfo=UTC)


class FakeMailbox:
    def __init__(self) -> None:
        self.before: date | None = None
        self.seen_old: list[str] = []
        self.deleted: list[list[str]] = []
        self.fail = False

    async def __aenter__(self) -> "FakeMailbox":
        return self

    async def __aexit__(self, *exc: object) -> None:
        return None

    async def list_seen_before(self, before: date) -> list[str]:
        self.before = before
        if self.fail:
            raise ImapError("boom")
        return list(self.seen_old)

    async def delete(self, uids: list[str]) -> None:
        self.deleted.append(list(uids))


def configure(monkeypatch: pytest.MonkeyPatch, box: FakeMailbox | None, **env: object) -> None:
    settings = Settings(
        IMAP_HOST="imap.example.com",
        IMAP_USER="bot",
        IMAP_PASSWORD="pw",  # noqa: S106
        **env,  # type: ignore[arg-type]
    )  # type: ignore[call-arg]
    monkeypatch.setattr("rumbo.jobs.inbound_mailbox_cleanup.get_settings", lambda: settings)
    monkeypatch.setattr("rumbo.jobs.inbound_mailbox_cleanup.get_mailbox", lambda s: box)


def test_job_is_registered_and_runs_daily() -> None:
    assert JOB.name == "inbound_mailbox_cleanup"
    assert JOB.interval_seconds == 24 * 60 * 60
    assert "inbound_mailbox_cleanup" in {j.name for j in JOBS}


def test_setting_defaults_to_30_days() -> None:
    assert Settings().imap_cleanup_days == 30  # type: ignore[call-arg]


async def test_deletes_seen_mails_older_than_30_days_by_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    box = FakeMailbox()
    box.seen_old = ["4", "9"]
    configure(monkeypatch, box)
    assert await cleanup_inbound_mailbox(None, NOW) == 2  # type: ignore[arg-type]
    assert box.before == date(2026, 10, 21)
    assert box.deleted == [["4", "9"]]


async def test_age_is_configurable(monkeypatch: pytest.MonkeyPatch) -> None:
    box = FakeMailbox()
    box.seen_old = ["1"]
    configure(monkeypatch, box, IMAP_CLEANUP_DAYS=7)
    await cleanup_inbound_mailbox(None, NOW)  # type: ignore[arg-type]
    assert box.before == date(2026, 11, 13)


async def test_nothing_old_deletes_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    box = FakeMailbox()
    configure(monkeypatch, box)
    assert await cleanup_inbound_mailbox(None, NOW) == 0  # type: ignore[arg-type]
    assert box.deleted == []


async def test_deletes_in_batches(monkeypatch: pytest.MonkeyPatch) -> None:
    box = FakeMailbox()
    box.seen_old = [str(i) for i in range(1, 451)]
    configure(monkeypatch, box)
    assert await cleanup_inbound_mailbox(None, NOW) == 450  # type: ignore[arg-type]
    assert [len(b) for b in box.deleted] == [200, 200, 50]


async def test_unconfigured_mailbox_is_a_noop(monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch, None)
    assert await cleanup_inbound_mailbox(None, NOW) == 0  # type: ignore[arg-type]


async def test_mailbox_failure_is_swallowed_and_retried_next_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    box = FakeMailbox()
    box.fail = True
    configure(monkeypatch, box)
    assert await cleanup_inbound_mailbox(None, NOW) == 0  # type: ignore[arg-type]
