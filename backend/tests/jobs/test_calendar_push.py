from datetime import UTC, datetime

import pytest

from rumbo.jobs import calendar_push
from rumbo.jobs.registry import JOBS
from tests.calendar_sync.conftest import FakeProviders


def test_job_registered_at_most_every_60_seconds() -> None:
    assert calendar_push.JOB in JOBS
    assert calendar_push.JOB.name == "calendar_push"
    assert calendar_push.JOB.interval_seconds <= 60


async def test_job_pushes_with_the_sessionmaker_and_providers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: dict[str, object] = {}

    async def fake_push(maker: object, now: datetime, providers: object, limit: int) -> int:
        seen.update(maker=maker, now=now, providers=providers, limit=limit)
        return 7

    providers = FakeProviders()
    maker = object()
    monkeypatch.setattr(calendar_push, "push_calendars", fake_push)
    monkeypatch.setattr(calendar_push, "get_sessionmaker", lambda: maker)
    monkeypatch.setattr(calendar_push, "get_providers", lambda: providers)
    now = datetime(2026, 1, 1, tzinfo=UTC)
    assert await calendar_push.JOB.func(None, now) == 7  # type: ignore[arg-type]
    assert seen["maker"] is maker and seen["providers"] is providers and seen["now"] == now
    assert seen["limit"] == 30
