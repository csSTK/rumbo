import logging
from typing import Any

import pytest

from rumbo import worker
from rumbo.config import get_settings
from rumbo.jobs.registry import JOBS
from rumbo.jobs.runner import Job, run_job
from rumbo.worker import register_jobs


class FakeScheduler:
    def __init__(self) -> None:
        self.added: list[dict] = []
        self.shut_down = False

    def add_job(self, func, trigger, **kwargs) -> None:
        self.added.append({"func": func, "trigger": trigger, **kwargs})

    def start(self) -> None:
        pass

    def shutdown(self) -> None:
        self.shut_down = True


class ReadyEvent:
    """Stands in for `asyncio.Event` so `main()` returns instead of waiting for a signal."""

    def set(self) -> None:
        pass

    async def wait(self) -> None:
        return None


async def _noop(session, now) -> int:
    return 0


def test_registers_each_job_at_its_interval() -> None:
    scheduler = FakeScheduler()
    sessionmaker = object()
    jobs = [Job("a", _noop, 30), Job("b", _noop, 600)]

    register_jobs(scheduler, sessionmaker, jobs)  # type: ignore[arg-type]

    assert [(j["id"], j["seconds"]) for j in scheduler.added] == [("a", 30), ("b", 600)]
    for added in scheduler.added:
        assert added["func"] is run_job
        assert added["trigger"] == "interval"
        assert added["max_instances"] == 1
        assert added["args"][1] is sessionmaker


def test_default_registry_includes_auth_cleanup() -> None:
    scheduler = FakeScheduler()
    register_jobs(scheduler, object())  # type: ignore[arg-type]
    assert {j["id"] for j in scheduler.added} == {job.name for job in JOBS}
    assert "auth_cleanup" in {job.name for job in JOBS}


@pytest.fixture
def valid_secret_key(monkeypatch: pytest.MonkeyPatch) -> None:
    """A 32-character RUMBO_SECRET_KEY (other tests export a short one, which only warns)."""
    monkeypatch.setenv("RUMBO_SECRET_KEY", "k" * 32)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.mark.asyncio
async def test_main_disposes_db_engine_on_exit(
    monkeypatch: pytest.MonkeyPatch, valid_secret_key: None
) -> None:
    scheduler = FakeScheduler()
    disposed: list[bool] = []

    async def fake_dispose() -> None:
        disposed.append(True)

    monkeypatch.setattr(worker, "AsyncIOScheduler", lambda: scheduler)
    monkeypatch.setattr(worker, "get_sessionmaker", lambda: object())
    monkeypatch.setattr(worker, "dispose_engine", fake_dispose, raising=False)
    monkeypatch.setattr(worker.asyncio, "Event", ReadyEvent)

    await worker.main()

    assert scheduler.shut_down is True
    assert disposed == [True]


@pytest.mark.asyncio
async def test_main_disposes_db_engine_even_if_scheduler_shutdown_fails(
    monkeypatch: pytest.MonkeyPatch, valid_secret_key: None
) -> None:
    scheduler: Any = FakeScheduler()
    disposed: list[bool] = []

    def failing_shutdown() -> None:
        raise RuntimeError("scheduler broke")

    async def fake_dispose() -> None:
        disposed.append(True)

    scheduler.shutdown = failing_shutdown
    monkeypatch.setattr(worker, "AsyncIOScheduler", lambda: scheduler)
    monkeypatch.setattr(worker, "get_sessionmaker", lambda: object())
    monkeypatch.setattr(worker, "dispose_engine", fake_dispose, raising=False)
    monkeypatch.setattr(worker.asyncio, "Event", ReadyEvent)

    with pytest.raises(RuntimeError, match="scheduler broke"):
        await worker.main()

    assert disposed == [True]


@pytest.mark.asyncio
async def test_main_logs_error_when_secret_key_is_missing(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    scheduler = FakeScheduler()

    async def fake_dispose() -> None:
        return None

    monkeypatch.setenv("RUMBO_SECRET_KEY", "")
    get_settings.cache_clear()
    monkeypatch.setattr(worker, "AsyncIOScheduler", lambda: scheduler)
    monkeypatch.setattr(worker, "get_sessionmaker", lambda: object())
    monkeypatch.setattr(worker, "dispose_engine", fake_dispose, raising=False)
    monkeypatch.setattr(worker.asyncio, "Event", ReadyEvent)

    try:
        with caplog.at_level(logging.INFO):
            await worker.main()
    finally:
        get_settings.cache_clear()

    assert scheduler.shut_down is True
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert len(errors) == 1
    assert "RUMBO_SECRET_KEY is not set" in errors[0].getMessage()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("env", "expected"),
    [
        ({"RUMBO_SECRET_KEY": "too-short"}, "openssl rand -base64 32"),
        (
            {
                "RUMBO_SECRET_KEY": "k" * 32,
                "PUBLIC_APP_URL": "https://rumbo.example.org",
                "RUMBO_COOKIE_SECURE": "false",
            },
            "RUMBO_COOKIE_SECURE=true",
        ),
        (
            {
                "RUMBO_SECRET_KEY": "k" * 32,
                "PUBLIC_APP_URL": "http://rumbo.example.org",
                "RUMBO_COOKIE_SECURE": "false",
                "RUMBO_DEV_LOGIN": "true",
            },
            "RUMBO_DEV_LOGIN",
        ),
    ],
)
async def test_main_starts_and_warns_on_weak_config(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    env: dict[str, str],
    expected: str,
) -> None:
    scheduler = FakeScheduler()

    async def fake_dispose() -> None:
        return None

    for key, value in env.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    monkeypatch.setattr(worker, "AsyncIOScheduler", lambda: scheduler)
    monkeypatch.setattr(worker, "get_sessionmaker", lambda: object())
    monkeypatch.setattr(worker, "dispose_engine", fake_dispose, raising=False)
    monkeypatch.setattr(worker.asyncio, "Event", ReadyEvent)

    try:
        with caplog.at_level(logging.INFO):
            await worker.main()
    finally:
        get_settings.cache_clear()

    assert scheduler.shut_down is True
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any(expected in w for w in warnings)
