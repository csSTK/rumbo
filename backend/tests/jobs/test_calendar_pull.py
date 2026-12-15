from datetime import UTC, datetime

import pytest

from rumbo.jobs import calendar_pull
from rumbo.jobs.registry import JOBS
from tests.calendar_sync.conftest import FakeProviders


def test_job_registered_every_ten_minutes() -> None:
    assert calendar_pull.JOB in JOBS
    assert calendar_pull.JOB.name == "calendar_pull"
    assert calendar_pull.JOB.interval_seconds == 600


async def test_job_pulls_with_the_sessionmaker_and_providers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: dict[str, object] = {}

    async def fake_pull(maker: object, now: datetime, providers: object, limit: int) -> int:
        seen.update(maker=maker, now=now, providers=providers, limit=limit)
        return 4

    providers = FakeProviders()
    maker = object()
    monkeypatch.setattr(calendar_pull, "pull_calendars", fake_pull)
    monkeypatch.setattr(calendar_pull, "get_sessionmaker", lambda: maker)
    monkeypatch.setattr(calendar_pull, "get_providers", lambda: providers)
    now = datetime(2026, 1, 1, tzinfo=UTC)
    assert await calendar_pull.JOB.func(None, now) == 4  # type: ignore[arg-type]
    assert seen["maker"] is maker and seen["providers"] is providers and seen["limit"] == 30
