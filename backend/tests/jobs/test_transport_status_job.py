from datetime import UTC, datetime

from rumbo.jobs import transport_status as job_mod
from rumbo.jobs.registry import JOBS


def test_registered_every_five_minutes() -> None:
    assert job_mod.JOB in JOBS
    assert job_mod.JOB.name == "transport_status"
    assert job_mod.JOB.interval_seconds == 300


async def test_job_calls_service_with_configured_sources(monkeypatch) -> None:  # type: ignore[no-untyped-def]
    calls: list[tuple[object, datetime, object]] = []
    maker = object()
    sources = {"db": object(), "sbb": object()}

    async def fake_poll(session, now, srcs):  # type: ignore[no-untyped-def]
        calls.append((session, now, srcs))
        return 3

    monkeypatch.setattr(job_mod, "poll_transport_status", fake_poll)
    monkeypatch.setattr(job_mod, "get_sessionmaker", lambda: maker)
    monkeypatch.setattr(job_mod, "get_transport_sources", lambda: sources)
    now = datetime(2026, 11, 14, tzinfo=UTC)
    session = object()
    assert await job_mod.JOB.func(session, now) == 3  # type: ignore[arg-type]
    assert calls == [(maker, now, sources)]
