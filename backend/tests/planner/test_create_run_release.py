"""create_run gives its usage reservation back when the run is not created, and a failing
release never replaces the original error."""

import logging

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.models import AiUsage


async def _two_running_drafts(a, db: AsyncSession) -> str:  # type: ignore[no-untyped-def]
    """Creates a trip with two running drafts, so a third create hits the running-drafts cap."""
    t = (await a.post("/api/trips", {"title": "T", "travel_style": "road_trip"})).json()["id"]
    for _ in range(2):
        assert (await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})).status_code == 201
    assert len((await db.scalars(select(AiUsage))).all()) == 2
    return t


async def test_refused_create_gives_its_reservation_back(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _two_running_drafts(a, db_session)
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})
    assert r.status_code == 409 and "already running" in r.text
    assert len((await db_session.scalars(select(AiUsage))).all()) == 2


async def test_failing_release_keeps_the_original_error_and_logs_it(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch, caplog
) -> None:
    a = await make_actor("a@example.com")
    t = await _two_running_drafts(a, db_session)

    async def broken_release(db, usage_id):  # type: ignore[no-untyped-def]
        raise RuntimeError("release exploded")

    monkeypatch.setattr(ai_service, "release_usage", broken_release)
    with caplog.at_level(logging.ERROR, logger="rumbo.planner.router"):
        r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})
    # the original 409 reaches the client, not the release failure
    assert r.status_code == 409 and "already running" in r.text
    failures = [rec for rec in caplog.records if rec.name == "rumbo.planner.router"]
    assert len(failures) == 1 and failures[0].exc_info is not None
    assert "release exploded" in str(failures[0].exc_info[1])
