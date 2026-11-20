"""Transport windows and the trip origin in AI drafts and 'Fix this day' (prompt data, repair)."""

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
from tests.helpers.trips import _day, _place, _stop, _trip
from tests.planner.test_draft import draft_json

SECRETS = ("XK7Q9Z", "123456", "Bring the red passport", "Secret Air")


async def _setup(make_actor, db: AsyncSession):  # type: ignore[no-untyped-def]
    """Editor with a key; a trip from Hamburg (origin) starting 2026-11-09 with a flight that
    leaves Hamburg 18:40 local on day 1 and lands in Beijing 10:55 local on day 2."""
    a = await make_actor("a@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    ham = Place(
        name="Hamburg",
        location=(10.0, 53.5),
        country_code="DE",
        timezone="Europe/Berlin",
        external_ref="t:ham",
    )
    pek = Place(
        name="Beijing",
        location=(116.4, 39.9),
        country_code="CN",
        timezone="Asia/Shanghai",
        external_ref="t:pek",
    )
    db.add_all([ham, pek])
    await db.commit()
    t = await _trip(
        a,
        start_date="2026-11-09",
        end_date="2026-11-10",
        origin_place_id=str(ham.id),
        vehicle_profile="car",
    )
    flight = {
        "type": "flight",
        "provider": "Secret Air",
        "confirmation_code": "XK7Q9Z",
        "price_minor": 123456,
        "currency": "EUR",
        "starts_at": "2026-11-09T17:40:00Z",
        "ends_at": "2026-11-10T02:55:00Z",
        "start_place_id": str(ham.id),
        "end_place_id": str(pek.id),
        "details": {"flight_number": "LH720", "seat": "Bring the red passport"},
    }
    r = await a.post(f"/api/trips/{t}/bookings", flight)
    assert r.status_code == 201, r.text
    return a, t


def _with_times(first: str, second: str) -> str:
    data = json.loads(draft_json())
    data["days"][0]["stops"][0]["arrival_time"] = first
    data["days"][1]["stops"][0]["arrival_time"] = second
    return json.dumps(data)


async def _draft(a, t, db, llm, replies):  # type: ignore[no-untyped-def]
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
    assert run is not None
    return run


async def test_draft_prompt_carries_origin_and_transport_but_no_booking_secrets(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _setup(make_actor, db_session)
    await _draft(a, t, db_session, llm, [reply(draft_json())])
    user = llm.requests[0].messages[0].content
    assert isinstance(user, str)
    data = user.split("Trip data:\n<untrusted>")[1].split("</untrusted>")[0]
    trip = json.loads(data)
    assert trip["origin"]["name"] == "Hamburg"
    (flight,) = trip["transport"]
    assert flight == {
        "kind": "flight",
        "number": "LH720",
        "from": "Hamburg",
        "to": "Beijing",
        "departs_local": "2026-11-09T18:40",
        "arrives_local": "2026-11-10T10:55",
        "departure_day": 1,
        "arrival_day": 2,
    }
    assert "windows" not in trip
    for secret in SECRETS:
        assert secret not in user


async def test_stop_during_the_flight_triggers_the_repair_round(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _setup(make_actor, db_session)
    run = await _draft(
        a,
        t,
        db_session,
        llm,
        [reply(_with_times("20:00", "12:00")), reply(_with_times("09:00", "12:00"))],
    )
    assert run.status == "proposed", run.error
    assert len(llm.requests) == 2
    repair = llm.requests[1].messages[-1].content
    assert isinstance(repair, str) and "stop_outside_presence" in repair
    proposal = DraftProposal.model_validate(run.proposal)
    assert [i.code for i in proposal.issues if i.code == "stop_outside_presence"] == []


async def test_unfixed_stop_outside_presence_stays_as_an_issue(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t = await _setup(make_actor, db_session)
    bad = _with_times("20:00", "12:00")
    run = await _draft(a, t, db_session, llm, [reply(bad), reply(bad)])
    assert len(llm.requests) == 2  # one repair round only
    proposal = DraftProposal.model_validate(run.proposal)
    found = [i for i in proposal.issues if i.code == "stop_outside_presence"]
    assert [i.day_index for i in found] == [0] and found[0].params["boundary"] == "departure"


async def test_stop_before_arrival_on_the_arrival_day_is_flagged(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _setup(make_actor, db_session)
    ok = _with_times("09:00", "08:00")  # 08:00 is before the 10:55 landing
    run = await _draft(a, t, db_session, llm, [reply(ok), reply(_with_times("09:00", "12:00"))])
    assert len(llm.requests) == 2 and run.status == "proposed"


async def test_no_transport_means_no_repair_and_no_transport_in_the_prompt(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a = await make_actor("a@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    t = await _trip(a, start_date="2026-11-09", end_date="2026-11-10", vehicle_profile="car")
    await _draft(a, t, db_session, llm, [reply(_with_times("20:00", "08:00"))])
    assert len(llm.requests) == 1
    user = llm.requests[0].messages[0].content
    assert isinstance(user, str) and '"transport"' not in user and '"origin"' not in user


async def test_reflow_snapshot_includes_the_days_transport(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t = await _setup(make_actor, db_session)
    day = await _day(a, t, title="Flight day")
    await _day(a, t, title="Arrival day")
    place = await _place(db_session, "Old one")
    await _stop(a, t, day["id"], place, kind="sight")
    r = await a.post(f"/api/trips/{t}/planner-runs", {"kind": "reflow", "day_id": day["id"]})
    assert r.status_code == 201, r.text
    llm.script = [
        reply(
            json.dumps(
                {
                    "region": "Germany",
                    "days": [
                        {
                            "title": "Fixed",
                            "stops": [
                                {
                                    "name": "Old one",
                                    "kind": "sight",
                                    "location_hint": "Old one",
                                    "duration_minutes": 30,
                                    "reason": "Keep.",
                                    "keep": 0,
                                }
                            ],
                        }
                    ],
                    "assumptions": [],
                }
            )
        )
    ]
    await run_draft(
        db_session, dataclasses.replace(a.jobs[-1], geocoder=FakeGeocoder(), router=FakeRouter())
    )
    user = llm.requests[0].messages[0].content
    assert isinstance(user, str)
    today = json.loads(user.split("Current day:\n<untrusted>")[1].split("</untrusted>")[0])
    (flight,) = today["transport"]
    assert flight["kind"] == "flight" and flight["number"] == "LH720"
    assert flight["travelling_today"] == ["18:40-24:00"]
    for secret in SECRETS:
        assert secret not in user


def test_arrival_time_accepts_only_plain_hh_mm() -> None:
    import pytest
    from pydantic import ValidationError

    from rumbo.planner.draft_schemas import LlmDraftStop

    base = {"name": "A", "kind": "sight", "location_hint": "A", "reason": "r"}
    assert LlmDraftStop(**base, arrival_time="11:30").arrival_time.isoformat() == "11:30:00"  # type: ignore[arg-type,union-attr]
    assert LlmDraftStop(**base).arrival_time is None  # type: ignore[arg-type]
    for bad in ("10:00+02:00", 3600, "10:00:30", "24:00", "9:00", ""):
        with pytest.raises(ValidationError):
            LlmDraftStop(**base, arrival_time=bad)  # type: ignore[arg-type]


async def test_aware_arrival_time_is_invalid_output_not_a_crash(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _setup(make_actor, db_session)
    bad = _with_times("10:00+02:00", "12:00")
    run = await _draft(a, t, db_session, llm, [reply(bad), reply(bad)])
    assert run.status == "failed" and len(llm.requests) == 2  # the one retry, then a clean failure
