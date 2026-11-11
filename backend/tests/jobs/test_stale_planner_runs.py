from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.jobs import stale_planner_runs
from rumbo.jobs.registry import JOBS
from rumbo.jobs.stale_planner_runs import (
    INTERVAL_SECONDS,
    JOB,
    STALE_ERROR,
    fail_stale_planner_runs,
    stale_cutoff,
)
from rumbo.planner.models import PlannerRun
from rumbo.trips.models import Trip

NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)
DRAFT_TIMEOUT = 300.0


class _Settings:
    draft_timeout = DRAFT_TIMEOUT


async def _trip_and_user(db: AsyncSession) -> tuple[User, Trip]:
    user = User(email=f"runs-{datetime.now().timestamp()}@example.com")
    trip = Trip(title="Alps", travel_style="road_trip")
    db.add_all([user, trip])
    await db.flush()
    return user, trip


async def _run(
    db: AsyncSession,
    user: User,
    trip: Trip,
    *,
    kind: str,
    status: str,
    created_at: datetime,
    error: str | None = None,
) -> PlannerRun:
    run = PlannerRun(
        trip_id=trip.id,
        created_by_user_id=user.id,
        kind=kind,
        status=status,
        prompt="Two days in the Alps",
        applied_days=[],
        error=error,
        created_at=created_at,
    )
    db.add(run)
    await db.flush()
    return run


async def _reload(db: AsyncSession, run: PlannerRun) -> PlannerRun:
    await db.refresh(run)
    return run


def test_stale_cutoff_is_twice_the_draft_timeout() -> None:
    assert stale_cutoff(NOW, DRAFT_TIMEOUT) == NOW - timedelta(seconds=600)
    assert stale_cutoff(NOW, DRAFT_TIMEOUT) < NOW - timedelta(seconds=DRAFT_TIMEOUT)


def test_job_is_named_and_runs_every_five_minutes() -> None:
    assert JOB.name == "stale_planner_runs"
    assert INTERVAL_SECONDS == 5 * 60
    assert JOB.interval_seconds == INTERVAL_SECONDS


def test_job_is_registered() -> None:
    assert "stale_planner_runs" in {job.name for job in JOBS}


async def test_fails_stale_running_draft_and_reflow_with_safe_message(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    old = NOW - timedelta(hours=1)
    draft = await _run(db_session, user, trip, kind="draft", status="running", created_at=old)
    reflow = await _run(db_session, user, trip, kind="reflow", status="running", created_at=old)

    assert await fail_stale_planner_runs(db_session, NOW) == 2

    for run in (draft, reflow):
        await _reload(db_session, run)
        assert run.status == "failed"
        assert run.error == STALE_ERROR
        assert run.error_code == "interrupted"


async def test_leaves_running_runs_younger_than_the_cutoff(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    recent = NOW - timedelta(seconds=599)
    run = await _run(db_session, user, trip, kind="draft", status="running", created_at=recent)

    assert await fail_stale_planner_runs(db_session, NOW) == 0
    assert (await _reload(db_session, run)).status == "running"


async def test_finished_runs_are_never_overwritten(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    old = NOW - timedelta(days=2)
    runs = [
        await _run(db_session, user, trip, kind="draft", status=status, created_at=old, error=None)
        for status in ("proposed", "applied", "discarded")
    ]
    failed = await _run(
        db_session, user, trip, kind="draft", status="failed", created_at=old, error="Model said no"
    )

    assert await fail_stale_planner_runs(db_session, NOW) == 0

    assert [(await _reload(db_session, run)).status for run in runs] == [
        "proposed",
        "applied",
        "discarded",
    ]
    assert (await _reload(db_session, failed)).error == "Model said no"


async def test_other_kinds_are_left_alone(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    old = NOW - timedelta(hours=1)
    feasibility = await _run(
        db_session, user, trip, kind="feasibility", status="running", created_at=old
    )

    assert await fail_stale_planner_runs(db_session, NOW) == 0
    assert (await _reload(db_session, feasibility)).status == "running"


async def test_cutoff_follows_the_fake_clock(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    started = NOW - timedelta(minutes=5)
    run = await _run(db_session, user, trip, kind="draft", status="running", created_at=started)

    assert await fail_stale_planner_runs(db_session, NOW) == 0
    assert await fail_stale_planner_runs(db_session, NOW + timedelta(minutes=6)) == 1
    assert (await _reload(db_session, run)).status == "failed"


async def test_second_pass_finds_nothing_new(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A failed run is not picked up again on the next tick.
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    await _run(
        db_session, user, trip, kind="draft", status="running", created_at=NOW - timedelta(days=1)
    )
    first = await fail_stale_planner_runs(db_session, NOW)
    second = await fail_stale_planner_runs(db_session, NOW)
    statuses = (await db_session.scalars(select(PlannerRun.status))).all()

    assert (first, second) == (1, 0)
    assert statuses == ["failed"]


async def test_job_discards_proposed_feasibility_runs_older_than_seven_days(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    old = await _run(
        db_session,
        user,
        trip,
        kind="feasibility",
        status="proposed",
        created_at=NOW - timedelta(days=7, minutes=1),
    )
    fresh = await _run(
        db_session,
        user,
        trip,
        kind="feasibility",
        status="proposed",
        created_at=NOW - timedelta(days=6, hours=23),
    )

    assert await JOB.func(db_session, NOW) == 1

    assert (await _reload(db_session, old)).status == "discarded"
    assert (await _reload(db_session, fresh)).status == "proposed"


async def test_feasibility_proposal_discard_follows_the_fake_clock(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    created = NOW
    run = await _run(
        db_session, user, trip, kind="feasibility", status="proposed", created_at=created
    )

    assert await JOB.func(db_session, created + timedelta(days=6)) == 0
    assert (await _reload(db_session, run)).status == "proposed"

    assert await JOB.func(db_session, created + timedelta(days=7, minutes=1)) == 1
    assert (await _reload(db_session, run)).status == "discarded"


async def test_job_leaves_other_proposals_and_finished_feasibility_runs_alone(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    old = NOW - timedelta(days=30)
    draft = await _run(db_session, user, trip, kind="draft", status="proposed", created_at=old)
    reflow = await _run(db_session, user, trip, kind="reflow", status="proposed", created_at=old)
    applied = await _run(
        db_session, user, trip, kind="feasibility", status="applied", created_at=old
    )
    discarded = await _run(
        db_session, user, trip, kind="feasibility", status="discarded", created_at=old
    )

    assert await JOB.func(db_session, NOW) == 0

    assert [
        (await _reload(db_session, run)).status for run in (draft, reflow, applied, discarded)
    ] == ["proposed", "proposed", "applied", "discarded"]


async def test_job_still_fails_stale_running_runs_and_discards_old_proposals(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stale_planner_runs, "get_settings", lambda: _Settings())
    user, trip = await _trip_and_user(db_session)
    stuck = await _run(
        db_session, user, trip, kind="draft", status="running", created_at=NOW - timedelta(days=1)
    )
    proposal = await _run(
        db_session,
        user,
        trip,
        kind="feasibility",
        status="proposed",
        created_at=NOW - timedelta(days=8),
    )

    assert await JOB.func(db_session, NOW) == 2

    assert (await _reload(db_session, stuck)).status == "failed"
    assert (await _reload(db_session, stuck)).error == STALE_ERROR
    assert (await _reload(db_session, proposal)).status == "discarded"
