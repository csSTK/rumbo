import dataclasses
import json
import uuid

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner.draft import run_draft
from rumbo.planner.models import PlannerRun
from rumbo.planner.router import draft_ai
from rumbo.planner.schemas import DraftProposal
from rumbo.trips.models import Place
from tests.assistant.conftest import reply
from tests.helpers.ai import KEY
from tests.helpers.planner import FakeGeocoder, FakeRouter


def stay_draft(stays: list[dict] | None = None, days: int = 5) -> str:
    stays = (
        stays
        if stays is not None
        else [
            {"name": "Lisbon", "location_hint": "Lisbon", "nights": 2},
            {"name": "Porto", "location_hint": "Porto", "nights": 3},
        ]
    )
    return json.dumps(
        {
            "region": "Portugal",
            "stays": stays,
            "days": [
                {
                    "title": f"Day {i + 1}",
                    "stops": [
                        {
                            "name": f"Sight {i}",
                            "kind": "sight",
                            "location_hint": f"Sight {i}",
                            "duration_minutes": 60,
                            "reason": "Pretty.",
                        }
                    ],
                }
                for i in range(days)
            ],
            "assumptions": [],
        }
    )


async def _cached(db: AsyncSession, name: str) -> str:
    place = Place(
        name=name,
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db.add(place)
    await db.commit()
    return str(place.id)


async def _start(make_actor, style="city_trip"):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    t = (await a.post("/api/trips", {"title": "Portugal", "travel_style": style})).json()["id"]
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "5 days, two bases"})
    assert r.status_code == 201, r.text
    return a, t, a.jobs[0], uuid.UUID(r.json()["id"])  # type: ignore[attr-defined]


async def _run(db: AsyncSession, job, run_id, geo=None) -> PlannerRun:  # type: ignore[no-untyped-def]
    job = dataclasses.replace(job, geocoder=geo or FakeGeocoder(), router=FakeRouter())
    await run_draft(db, job)
    run = await db.scalar(
        select(PlannerRun).where(PlannerRun.id == run_id).execution_options(populate_existing=True)
    )
    assert run is not None
    return run


async def test_two_stay_draft_is_proposed_with_resolved_stay_places(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(stay_draft())]
    run = await _run(db_session, job, rid)
    assert run.status == "proposed", run.error
    p = DraftProposal.model_validate(run.proposal)
    assert [(s.name, s.nights) for s in p.stays] == [("Lisbon", 2), ("Porto", 3)]
    assert all(s.place_id is not None and not s.unresolved for s in p.stays)
    assert all(s.longitude is not None for s in p.stays)
    assert len(p.days) == 5


async def test_draft_without_stays_stays_as_before(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(stay_draft(stays=[]))]
    run = await _run(db_session, job, rid)
    assert run.status == "proposed"
    assert DraftProposal.model_validate(run.proposal).stays == []


@pytest.mark.parametrize(
    "bad",
    [
        [{"name": "Lisbon", "location_hint": "Lisbon", "nights": 0}],
        [{"name": "Lisbon", "location_hint": "Lisbon", "nights": 61}],
        [{"name": "Lisbon", "location_hint": "Lisbon", "nights": 2}],  # 2 nights, 5 days
    ],
)
async def test_invalid_nights_are_rejected_and_retried_once(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, bad
) -> None:
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(stay_draft(stays=bad)), reply(stay_draft())]
    run = await _run(db_session, job, rid)
    assert run.status == "proposed" and len(llm.requests) == 2
    assert len(DraftProposal.model_validate(run.proposal).stays) == 2


async def test_invalid_nights_twice_fail_the_run(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    bad = [{"name": "Lisbon", "location_hint": "Lisbon", "nights": 99}]
    llm.script = [reply(stay_draft(stays=bad)), reply(stay_draft(stays=bad))]
    run = await _run(db_session, job, rid)
    assert run.status == "failed" and run.proposal is None and len(llm.requests) == 2


async def test_stay_hint_that_finds_nothing_is_flagged_and_repaired(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(stay_draft()), reply(stay_draft())]
    run = await _run(db_session, job, rid, FakeGeocoder(missing=("Porto",)))
    p = DraftProposal.model_validate(run.proposal)
    assert len(llm.requests) == 2  # blocking issue -> one repair round
    assert [s.unresolved for s in p.stays] == [False, True]
    assert any(i.code == "unresolved_place" and i.day_index == 2 for i in p.issues)
    stay_issue = next(i for i in p.issues if i.code == "unresolved_place" and i.day_index == 2)
    assert stay_issue.params["stay"] == 1 and stay_issue.params["name"]


async def test_prompt_lists_existing_stays_and_asks_for_stays(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a = await make_actor("a@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    t = (await a.post("/api/trips", {"title": "P", "travel_style": "city_trip"})).json()["id"]
    place = await _cached(db_session, "Lisboa")
    assert (
        await a.post(f"/api/trips/{t}/stays", {"place_id": place, "nights": 3})
    ).status_code == 201
    await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "more"})
    job = a.jobs[0]  # type: ignore[attr-defined]
    assert job.trip.stays == [{"name": "Lisboa", "nights": 3}]
    assert "Lisboa" in job.trip.for_prompt()["stays"][0]["name"]
    from rumbo.planner.prompts import SYSTEM_PROMPT

    assert "stays" in SYSTEM_PROMPT and "nights" in SYSTEM_PROMPT


async def test_reflow_schema_has_no_stays() -> None:
    from rumbo.planner.reflow import LlmReflow

    assert "stays" not in LlmReflow.model_json_schema()["properties"]


# --- apply ----------------------------------------------------------------------------------


async def _proposed(a, t, db, llm, job, rid, geo=None):  # type: ignore[no-untyped-def]
    llm.script = [reply(stay_draft())]
    run = await _run(db, job, rid, geo)
    assert run.status == "proposed", run.error
    return f"/api/trips/{t}/planner-runs/{rid}/apply"


async def test_apply_two_stay_draft_creates_two_stays_with_right_day_counts(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    url = await _proposed(a, t, db_session, llm, job, rid)
    r = await a.post(url, {})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "applied" and r.json()["applied_days"] == [0, 1, 2, 3, 4]
    stays = (await a.get(f"/api/trips/{t}/stays")).json()
    assert [(s["nights"], s["position"]) for s in stays] == [(2, 0), (3, 1)]
    days = (await a.get(f"/api/trips/{t}/days")).json()
    assert [d["stay_id"] for d in days] == [stays[0]["id"]] * 2 + [stays[1]["id"]] * 3
    assert [d["title"] for d in days] == [f"Day {i + 1}" for i in range(5)]
    assert [d["position"] for d in days] == [0, 1, 2, 3, 4]
    assert all(len(d["stops"]) == 1 for d in days)
    # the stay places are the resolved ones
    run = (await a.get(f"/api/trips/{t}/planner-runs/{rid}")).json()
    assert [s["place_id"] for s in stays] == [s["place_id"] for s in run["proposal"]["stays"]]


async def test_apply_appends_stays_after_existing_ones(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    place = await _cached(db_session, "Faro")
    await a.post(f"/api/trips/{t}/stays", {"place_id": place, "nights": 1})
    url = await _proposed(a, t, db_session, llm, job, rid)
    assert (await a.post(url, {})).status_code == 200
    stays = (await a.get(f"/api/trips/{t}/stays")).json()
    assert [(s["nights"], s["position"]) for s in stays] == [(1, 0), (2, 1), (3, 2)]
    assert len((await a.get(f"/api/trips/{t}/days")).json()) == 6


async def test_stays_apply_whole_stays_only(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    url = await _proposed(a, t, db_session, llm, job, rid)
    r = await a.post(url, {"days": [0]})  # half of the first stay
    assert r.status_code == 422
    assert (await a.get(f"/api/trips/{t}/stays")).json() == []
    assert (await a.get(f"/api/trips/{t}/days")).json() == []
    r = await a.post(url, {"days": [2, 3, 4]})  # the whole second stay
    assert r.status_code == 200 and r.json()["status"] == "proposed"
    assert [s["nights"] for s in (await a.get(f"/api/trips/{t}/stays")).json()] == [3]
    r = await a.post(url, {})
    assert r.status_code == 200 and r.json()["status"] == "applied"
    assert [s["nights"] for s in (await a.get(f"/api/trips/{t}/stays")).json()] == [3, 2]


async def test_unresolved_stay_cannot_be_applied(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(stay_draft()), reply(stay_draft())]
    await _run(db_session, job, rid, FakeGeocoder(missing=("Porto",)))
    url = f"/api/trips/{t}/planner-runs/{rid}/apply"
    r = await a.post(url, {})
    assert r.status_code == 422 and "unresolved" in r.text
    assert (await a.get(f"/api/trips/{t}/stays")).json() == []  # nothing written
    assert (await a.get(f"/api/trips/{t}/days")).json() == []


async def test_tampered_stored_nights_are_not_applied(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    url = await _proposed(a, t, db_session, llm, job, rid)
    run = await db_session.get(PlannerRun, rid)
    assert run is not None and run.proposal is not None
    bad = {**run.proposal, "stays": [{**run.proposal["stays"][0], "nights": 500}]}
    run.proposal = bad
    await db_session.commit()
    assert (await a.post(url, {})).status_code == 422
    assert (await a.get(f"/api/trips/{t}/stays")).json() == []
