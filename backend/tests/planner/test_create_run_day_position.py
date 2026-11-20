"""A new draft run starts at the position where apply appends its days, so date-based checks
(closed, transport windows) use the dates the draft days will really get."""

import dataclasses
import json
import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner.draft import run_draft
from rumbo.planner.models import PlannerRun
from rumbo.planner.router import draft_ai
from rumbo.planner.schemas import DraftProposal
from rumbo.trips.models import Place
from tests.helpers.ai import KEY
from tests.helpers.llm import reply
from tests.helpers.planner import FakeGeocoder, FakeRouter
from tests.helpers.trips import _day, _trip
from tests.planner.test_draft import draft_json


async def test_draft_job_starts_after_existing_days(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2026-11-09")
    await _day(a, t)
    await _day(a, t)
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})
    assert r.status_code == 201, r.text
    (job,) = a.jobs  # type: ignore[attr-defined]
    assert job.day_position == 2


async def test_draft_job_starts_at_zero_on_empty_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2026-11-09")
    await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})
    (job,) = a.jobs  # type: ignore[attr-defined]
    assert job.day_position == 0


async def _drafted(a, t, db, llm, replies):  # type: ignore[no-untyped-def]
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "two days"})
    assert r.status_code == 201, r.text
    llm.script = list(replies)
    await run_draft(
        db, dataclasses.replace(a.jobs[-1], geocoder=FakeGeocoder(), router=FakeRouter())
    )
    run = await db.scalar(
        select(PlannerRun)
        .where(PlannerRun.id == uuid.UUID(r.json()["id"]))
        .execution_options(populate_existing=True)
    )
    assert run is not None and run.status == "proposed", run.error
    return DraftProposal.model_validate(run.proposal)


async def _actor_with_two_days(make_actor, db, **trip):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    # 2026-11-09 is a Monday: with two days already there, draft day 1 is Wednesday
    t = await _trip(
        a, start_date="2026-11-09", end_date="2026-11-15", vehicle_profile="car", **trip
    )
    await _day(a, t)
    await _day(a, t)
    return a, t


def _timed(arrival: str) -> str:
    data = json.loads(draft_json(days=1))
    data["days"][0]["stops"][0]["arrival_time"] = arrival
    return json.dumps(data)


async def _museum(db: AsyncSession, hours: str) -> None:
    db.add(
        Place(
            name="Sight a0",
            location=(-9.1, 38.1),
            country_code="PT",
            timezone="Europe/Lisbon",
            external_ref="fake:Sight a0, Portugal",
            opening_hours=hours,
        )
    )
    await db.commit()


async def test_closed_check_uses_the_date_after_the_existing_days(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _actor_with_two_days(make_actor, db_session)
    await _museum(db_session, "Mo-Tu 09:00-18:00")  # open on the trip's Monday, closed Wednesday
    same = reply(_timed("10:00"))
    proposal = await _drafted(a, t, db_session, llm, [same, same])
    assert any(i.code == "closed" and "Wed" in i.message for i in proposal.issues), proposal.issues


async def test_open_on_the_draft_day_is_not_reported_closed(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _actor_with_two_days(make_actor, db_session)
    await _museum(db_session, "We-Th 09:00-18:00")  # closed on Monday, open Wednesday
    proposal = await _drafted(a, t, db_session, llm, [reply(_timed("10:00"))])
    assert not [i for i in proposal.issues if i.code == "closed"], proposal.issues


async def test_transport_window_lands_on_the_date_after_the_existing_days(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _actor_with_two_days(make_actor, db_session)
    ham = Place(
        name="Hamburg", location=(10.0, 53.5), country_code="DE",
        timezone="Europe/Berlin", external_ref="t:ham",
    )  # fmt: skip
    pek = Place(
        name="Beijing", location=(116.4, 39.9), country_code="CN",
        timezone="Asia/Shanghai", external_ref="t:pek",
    )  # fmt: skip
    db_session.add_all([ham, pek])
    await db_session.commit()
    flight = {
        "type": "flight",
        "starts_at": "2026-11-10T17:40:00Z",
        "ends_at": "2026-11-11T02:55:00Z",  # lands 10:55 local on Wednesday = draft day 1
        "start_place_id": str(ham.id),
        "end_place_id": str(pek.id),
        "details": {"flight_number": "LH720"},
    }
    assert (await a.post(f"/api/trips/{t}/bookings", flight)).status_code == 201
    bad = reply(_timed("08:00"))  # before the landing
    proposal = await _drafted(a, t, db_session, llm, [bad, bad])
    found = [i for i in proposal.issues if i.code == "stop_outside_presence"]
    assert [i.day_index for i in found] == [0] and found[0].params["boundary"] == "arrival"
