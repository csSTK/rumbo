import copy
import dataclasses
import json
import uuid

import pytest
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner.draft import run_draft
from rumbo.planner.draft_schemas import LlmStayDraft
from rumbo.planner.models import PlannerRun
from rumbo.planner.prompts import SYSTEM_PROMPT
from rumbo.planner.router import draft_ai
from rumbo.planner.schemas import DraftProposal
from rumbo.pois.accommodation import AccommodationRateLimitedError, AccommodationUnavailableError
from tests.assistant.conftest import reply
from tests.helpers.ai import KEY
from tests.helpers.planner import FakeGeocoder, FakeLodgingSearch, FakeRouter
from tests.planner.test_stays_draft import stay_draft

LISBON = {
    "name": "Lisbon",
    "location_hint": "Lisbon",
    "nights": 3,
    "lodgings": [
        {"name": "Hotel Rossio", "location_hint": "Rossio", "first_night": 0, "last_night": 1},
        {"name": "Hostel Alfama", "location_hint": "Alfama", "first_night": 2, "last_night": 2},
    ],
}
PORTO = {"name": "Porto", "location_hint": "Porto", "nights": 2}
BOX = (-9.3, 38.6, -9.0, 38.8)


def draft(stays: list[dict] | None = None) -> str:
    return stay_draft(stays=stays if stays is not None else [LISBON, PORTO], days=5)


class _Geo(FakeGeocoder):
    """Gives Lisbon a bbox so the lodging search can be biased to it."""

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        found = await super().search(query, near, bbox, scope, lang)
        if query.startswith("Lisbon") and found:
            found = [dataclasses.replace(found[0], bbox=BOX)]
        return found


async def _start(make_actor):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    body = {"title": "Portugal", "travel_style": "city_trip"}
    t = (await a.post("/api/trips", body)).json()["id"]
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "5 days, hotels please"})
    assert r.status_code == 201, r.text
    return a, t, a.jobs[0], uuid.UUID(r.json()["id"])  # type: ignore[attr-defined]


async def _run(db: AsyncSession, job, rid, search=None, with_search=True):  # type: ignore[no-untyped-def]
    job = dataclasses.replace(
        job,
        geocoder=_Geo(),
        router=FakeRouter(),
        lodging_search=(search or FakeLodgingSearch()) if with_search else None,
    )
    await run_draft(db, job)
    run = await db.scalar(
        select(PlannerRun).where(PlannerRun.id == rid).execution_options(populate_existing=True)
    )
    assert run is not None
    return run


# --- schema ---------------------------------------------------------------------------------


def _lodging(first: int, last: int) -> dict:
    return {"name": "H", "location_hint": "H", "first_night": first, "last_night": last}


def _schema(lodgings: list[dict]) -> LlmStayDraft:
    stay = {"name": "L", "location_hint": "L", "nights": 3, "lodgings": lodgings}
    return LlmStayDraft.model_validate_json(draft([stay, {**PORTO}]))


def test_schema_accepts_lodgings_inside_the_stay() -> None:
    assert len(_schema([_lodging(0, 1), _lodging(2, 2)]).stays[0].lodgings) == 2


@pytest.mark.parametrize(
    "bad",
    [
        [_lodging(0, 3)],  # last night outside the stay (3 nights: 0..2)
        [_lodging(3, 3)],
        [_lodging(-1, 0)],
        [_lodging(2, 1)],  # last before first
        [_lodging(0, 1), _lodging(1, 2)],  # overlap
        [_lodging(0, 2), _lodging(1, 1)],  # contained
    ],
)
def test_schema_rejects_out_of_range_and_overlapping_nights(bad: list[dict]) -> None:
    with pytest.raises(ValidationError):
        _schema(bad)


def test_schema_ignores_invented_ids_on_lodgings() -> None:
    d = _schema([{**_lodging(0, 0), "place_id": str(uuid.uuid4())}])
    assert not hasattr(d.stays[0].lodgings[0], "place_id")


def test_stay_without_lodgings_is_unchanged() -> None:
    plain = {k: v for k, v in LISBON.items() if k != "lodgings"}
    assert LlmStayDraft.model_validate_json(draft([plain, PORTO])).stays[0].lodgings == []


# --- pipeline -------------------------------------------------------------------------------


async def test_lodging_hints_are_resolved_biased_to_the_stay(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(draft())]
    search = FakeLodgingSearch()
    run = await _run(db_session, job, rid, search)
    assert run.status == "proposed", run.error
    lisbon, porto = DraftProposal.model_validate(run.proposal).stays
    assert [(x.name, x.first_night, x.last_night) for x in lisbon.lodgings] == [
        ("Hotel Rossio", 0, 1),
        ("Hotel Alfama", 2, 2),  # the resolved place's name
    ]
    assert all(x.place_id and x.longitude is not None for x in lisbon.lodgings)
    assert porto.lodgings == []
    assert len(search.calls) == 2
    for call in search.calls:
        assert call["bbox"] == BOX
        assert call["near"] == (lisbon.longitude, lisbon.latitude)
        assert call["lang"] == "en"


async def test_unresolved_lodging_is_dropped_with_an_assumption(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(draft())]
    run = await _run(db_session, job, rid, FakeLodgingSearch(missing=("Alfama",)))
    p = DraftProposal.model_validate(run.proposal)
    assert [x.name for x in p.stays[0].lodgings] == ["Hotel Rossio"]
    assert any("Hostel Alfama" in note for note in p.assumptions)
    assert not any(i.severity == "error" for i in p.issues)  # nothing blocks the apply


async def test_lodgings_are_dropped_when_the_provider_is_busy(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(draft())]
    search = FakeLodgingSearch()
    search.error = AccommodationRateLimitedError(5)
    run = await _run(db_session, job, rid, search)
    p = DraftProposal.model_validate(run.proposal)
    assert run.status == "proposed" and p.stays[0].lodgings == []
    assert len(p.assumptions) == 2
    assert len(search.calls) == 1  # a busy provider is not asked again


async def test_search_outage_does_not_fail_the_run(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(draft())]
    search = FakeLodgingSearch()
    search.error = AccommodationUnavailableError("down")
    run = await _run(db_session, job, rid, search)
    assert run.status == "proposed"
    assert DraftProposal.model_validate(run.proposal).stays[0].lodgings == []


async def test_no_lodging_search_drops_lodgings_without_inventing_places(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(draft())]
    run = await _run(db_session, job, rid, with_search=False)
    p = DraftProposal.model_validate(run.proposal)
    assert p.stays[0].lodgings == [] and len(p.assumptions) == 2


async def test_lodging_search_calls_are_capped(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.planner.draft import MAX_LODGING_SEARCHES

    a, t, job, rid = await _start(make_actor)
    n = MAX_LODGING_SEARCHES + 5
    many = {
        "name": "Lisbon",
        "location_hint": "Lisbon",
        "nights": n,
        "lodgings": [
            {"name": f"H{i}", "location_hint": f"H{i}", "first_night": i, "last_night": i}
            for i in range(n)
        ],
    }
    llm.script = [reply(stay_draft(stays=[many], days=n))]
    search = FakeLodgingSearch()
    run = await _run(db_session, job, rid, search)
    assert run.status == "proposed", run.error
    assert len(search.calls) == MAX_LODGING_SEARCHES
    p = DraftProposal.model_validate(run.proposal)
    assert len(p.stays[0].lodgings) == MAX_LODGING_SEARCHES


async def test_invalid_lodging_nights_are_retried_once(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    bad = {**LISBON, "lodgings": [_lodging(0, 5), _lodging(0, 0)]}
    llm.script = [reply(draft([bad, PORTO])), reply(draft())]
    run = await _run(db_session, job, rid)
    assert run.status == "proposed" and len(llm.requests) == 2
    assert len(DraftProposal.model_validate(run.proposal).stays[0].lodgings) == 2


async def test_invalid_lodging_nights_twice_fail_the_run(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    bad = {**LISBON, "lodgings": [_lodging(0, 1), _lodging(1, 2)]}
    llm.script = [reply(draft([bad, PORTO])), reply(draft([bad, PORTO]))]
    run = await _run(db_session, job, rid)
    assert run.status == "failed" and run.proposal is None


# --- prompt ---------------------------------------------------------------------------------


def test_prompt_asks_for_lodgings_only_when_requested_or_suggested() -> None:
    assert "lodgings" in SYSTEM_PROMPT and "first_night" in SYSTEM_PROMPT
    section = SYSTEM_PROMPT.split("- lodgings", 1)[1].split("\n- ", 1)[0].lower()
    assert "only" in section and "accommodation" in section and "style" in section


# --- apply ----------------------------------------------------------------------------------


async def _proposed(a, t, db, llm, job, rid):  # type: ignore[no-untyped-def]
    llm.script = [reply(draft())]
    run = await _run(db, job, rid)
    assert run.status == "proposed", run.error
    return f"/api/trips/{t}/planner-runs/{rid}/apply"


async def test_apply_creates_lodgings_on_the_right_days(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    url = await _proposed(a, t, db_session, llm, job, rid)
    r = await a.post(url, {})
    assert r.status_code == 200, r.text
    days = (await a.get(f"/api/trips/{t}/days")).json()
    lodgings = (await a.get(f"/api/trips/{t}/lodgings")).json()
    assert len(lodgings) == 2
    by_name = {x["place"]["name"]: x for x in lodgings}
    rossio, alfama = by_name["Hotel Rossio"], by_name["Hotel Alfama"]
    assert rossio["day_ids"] == [days[0]["id"], days[1]["id"]]
    assert alfama["day_ids"] == [days[2]["id"]]
    assert [d["lodging_id"] for d in days] == [rossio["id"]] * 2 + [alfama["id"], None, None]


async def test_apply_without_lodgings_creates_none(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    plain = {k: v for k, v in LISBON.items() if k != "lodgings"}
    llm.script = [reply(draft([plain, PORTO]))]
    await _run(db_session, job, rid)
    assert (await a.post(f"/api/trips/{t}/planner-runs/{rid}/apply", {})).status_code == 200
    assert (await a.get(f"/api/trips/{t}/lodgings")).json() == []


async def _tamper(db: AsyncSession, rid, change) -> None:  # type: ignore[no-untyped-def]
    run = await db.get(PlannerRun, rid)
    assert run is not None and run.proposal is not None
    stay = copy.deepcopy(run.proposal["stays"][0])  # a new object, so the change is detected
    change(stay)
    run.proposal = {**run.proposal, "stays": [stay, *run.proposal["stays"][1:]]}
    await db.commit()


async def test_apply_is_all_or_nothing_when_a_lodging_cannot_be_written(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    url = await _proposed(a, t, db_session, llm, job, rid)

    def point_to_missing_place(stay: dict) -> None:
        stay["lodgings"][1]["place_id"] = str(uuid.uuid4())

    await _tamper(db_session, rid, point_to_missing_place)
    r = await a.post(url, {})
    assert r.status_code == 422, r.text
    assert (await a.get(f"/api/trips/{t}/stays")).json() == []
    assert (await a.get(f"/api/trips/{t}/days")).json() == []
    assert (await a.get(f"/api/trips/{t}/lodgings")).json() == []
    again = await db_session.get(PlannerRun, rid, populate_existing=True)
    assert again is not None and again.status == "proposed"


@pytest.mark.parametrize(
    "nights",
    [[(0, 1), (1, 2)], [(0, 3)]],  # overlap; outside the 3-night stay
)
async def test_tampered_lodging_nights_are_not_applied(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, nights
) -> None:
    a, t, job, rid = await _start(make_actor)
    url = await _proposed(a, t, db_session, llm, job, rid)

    def set_nights(stay: dict) -> None:
        first = stay["lodgings"][0]
        stay["lodgings"] = [{**first, "first_night": f, "last_night": last} for f, last in nights]

    await _tamper(db_session, rid, set_nights)
    assert (await a.post(url, {})).status_code == 422
    assert (await a.get(f"/api/trips/{t}/lodgings")).json() == []
    assert (await a.get(f"/api/trips/{t}/days")).json() == []


def test_proposal_schema_exposes_lodgings() -> None:
    """`PlannerRunOut.proposal` is a free dict in OpenAPI, so the proposal model's own JSON
    schema is what documents the new fields."""
    defs = DraftProposal.model_json_schema()["$defs"]
    assert "lodgings" in defs["DraftStay"]["properties"]
    assert {"name", "place_id", "first_night", "last_night"} <= set(
        defs["DraftLodging"]["properties"]
    )


def test_proposal_json_roundtrip_keeps_lodgings() -> None:
    lodging = {"name": "H", "place_id": str(uuid.uuid4()), "first_night": 0, "last_night": 1}
    raw = {
        "days": [{"title": "d"}, {"title": "e"}],
        "stays": [{"name": "L", "place_id": str(uuid.uuid4()), "nights": 2, "lodgings": [lodging]}],
    }
    p = DraftProposal.model_validate(raw)
    assert DraftProposal.model_validate(json.loads(p.model_dump_json())) == p


async def test_created_draft_job_carries_the_lodging_search(make_actor, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    assert job.lodging_search is not None
    assert hasattr(a.app.state, "accommodation_cache")  # shared with the places router


# --- resolved lodging: address hits and the shown name ---------------------------------------


class _KindSearch(FakeLodgingSearch):
    """Like the fake search, but `kinds` maps a hint text to the kind of the hit; a hint in
    `extra_address` also gets an address hit after the lodging hit."""

    def __init__(self, kinds: dict[str, str]) -> None:
        super().__init__()
        self.kinds = kinds

    async def __call__(self, db, *, query, near, bbox, lang):  # type: ignore[no-untyped-def]
        hits = await super().__call__(db, query=query, near=near, bbox=bbox, lang=lang)
        for text, kind in self.kinds.items():
            if text in query:
                return [h.model_copy(update={"kind": kind}) for h in hits]
        return hits


async def test_lodging_with_only_address_hits_is_dropped_with_an_assumption(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    llm.script = [reply(draft())]
    run = await _run(db_session, job, rid, _KindSearch({"Alfama": "address"}))
    p = DraftProposal.model_validate(run.proposal)
    assert [x.name for x in p.stays[0].lodgings] == ["Hotel Rossio"]
    assert any("Hostel Alfama" in note for note in p.assumptions)


async def test_lodging_shows_the_name_of_the_resolved_place(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, job, rid = await _start(make_actor)
    stay = {
        "name": "Lisbon",
        "location_hint": "Lisbon",
        "nights": 2,
        "lodgings": [
            {"name": "Rossio Inn", "location_hint": "Rossio", "first_night": 0, "last_night": 1}
        ],
    }
    llm.script = [reply(stay_draft(stays=[stay], days=2))]
    run = await _run(db_session, job, rid, FakeLodgingSearch())
    p = DraftProposal.model_validate(run.proposal)
    # the fake search names its hit "Hotel <hint>", not what the model called it
    assert [x.name for x in p.stays[0].lodgings] == ["Hotel Rossio"]


async def test_proposal_does_not_warn_no_overnight_for_nights_covered_by_a_lodging(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await _start(make_actor)
    lisbon = {**LISBON, "lodgings": [LISBON["lodgings"][0]]}  # nights 0-1 of 3
    llm.script = [reply(draft([lisbon, PORTO]))]
    run = await _run(db_session, job, rid, FakeLodgingSearch())
    p = DraftProposal.model_validate(run.proposal)
    warned = sorted(i.day_index for i in p.issues if i.code == "no_overnight")
    # days 0-1 are covered; day 2 (uncovered night) and day 3 (Porto) still warn; day 4 is last
    assert warned == [2, 3]
