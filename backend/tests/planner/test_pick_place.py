"""Plausibility flags on draft/reflow places and the pick-place endpoint."""

import uuid

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.geocoding import GeocodedPlace
from rumbo.planner import runs
from rumbo.planner.models import PlannerRun
from rumbo.planner.schemas import DraftProposal, ReflowProposal
from rumbo.pois.schemas import AccommodationOut
from rumbo.pois.service import to_out
from rumbo.trips.models import Place
from tests.assistant.conftest import reply
from tests.helpers.planner import FakeGeocoder, FakeLodgingSearch, FakeRouter
from tests.helpers.trips import _days, _trip
from tests.planner import test_draft, test_lodgings_draft, test_reflow, test_stays_draft


def _hit(name: str, ref: str, lon: float, lat: float) -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=lon,
        latitude=lat,
        address=None,
        country_code="PT",
        timezone="Europe/Lisbon",
        category=None,
        external_ref=ref,
    )


class FarGeocoder(FakeGeocoder):
    """A query containing `far` gets a namesake in Tokyo first and three nearby results after
    it; every other query is answered like FakeGeocoder."""

    def __init__(self, far: str = "Camp") -> None:
        super().__init__()
        self.far = far

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        found = await super().search(query, near, bbox, scope, lang)
        if self.far not in query:
            return found
        return [
            _hit(f"Found {query}", f"far:{query}", 139.7, 35.7),
            *(
                _hit(f"Found {query} {i}", f"near:{query}:{i}", -9.0 + i * 0.01, 38.7)
                for i in range(7)
            ),
        ]


class MismatchGeocoder(FakeGeocoder):
    """A query containing `odd` gets a result whose name shares nothing with the hint."""

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        found = await super().search(query, near, bbox, scope, lang)
        if "Porto" not in query:
            return found
        return [
            _hit("Zzz Elsewhere", f"odd:{query}", -9.0, 38.5),
            _hit("Porto Alt", f"alt:{query}", -9.01, 38.5),
        ]


# --- draft ------------------------------------------------------------------------------------


async def test_draft_flags_a_far_stop_with_stored_alternatives(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, job, rid = await test_draft._start(make_actor, db_session, llm)
    llm.repeat = reply(test_draft.draft_json(days=1))
    geo = FarGeocoder()
    run = await test_draft._run(db_session, job, geo, FakeRouter(), rid)
    stops = DraftProposal.model_validate(run.proposal).days[0].stops
    plain, flagged = stops
    assert plain.check_place is None and plain.alternatives == []
    assert flagged.check_place == "too_far" and not flagged.unresolved
    assert len(flagged.alternatives) == 5  # capped
    ids = {x.place_id for x in flagged.alternatives}
    rows = (await db_session.scalars(select(Place).where(Place.id.in_(ids)))).all()
    assert len(rows) == 5 and flagged.place_id not in ids
    assert len(geo.calls) == 2  # no extra geocoder calls


async def test_draft_without_a_flag_stores_no_alternative_places(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, job, rid = await test_draft._start(make_actor, db_session, llm)
    llm.repeat = reply(test_draft.draft_json(days=2))
    geo = FakeGeocoder()
    run = await test_draft._run(db_session, job, geo, FakeRouter(), rid)
    stops = DraftProposal.model_validate(run.proposal).days
    assert all(s.check_place is None and s.alternatives == [] for d in stops for s in d.stops)
    assert len(geo.calls) == 4


async def test_draft_flags_a_stay_whose_name_does_not_match(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, job, rid = await test_stays_draft._start(make_actor)
    llm.repeat = reply(test_stays_draft.stay_draft())
    run = await test_stays_draft._run(db_session, job, rid, geo=MismatchGeocoder())
    stays = DraftProposal.model_validate(run.proposal).stays
    assert stays[0].check_place is None
    assert stays[1].check_place == "name_mismatch"
    assert [x.name for x in stays[1].alternatives] == ["Porto Alt"]


async def test_draft_flags_a_lodging_outside_the_stay_area(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, monkeypatch
) -> None:
    # the fake geocoder places Lisbon at (-8.9, 38.1): give it an area box around that
    monkeypatch.setattr(test_lodgings_draft, "BOX", (-9.0, 38.0, -8.8, 38.2))
    a, t, job, rid = await test_lodgings_draft._start(make_actor)
    llm.repeat = reply(test_lodgings_draft.draft())

    class Search(FakeLodgingSearch):
        async def __call__(self, db, *, query, near, bbox, lang):  # type: ignore[no-untyped-def]
            hits = await super().__call__(db, query=query, near=near, bbox=bbox, lang=lang)
            if not hits or "Rossio" not in query:
                return hits
            far = Place(
                name="Hotel Rossio",
                location=(139.7, 35.7),
                country_code="JP",
                timezone="Asia/Tokyo",
                external_ref="far-lodging",
            )
            db.add(far)
            await db.flush()
            return [AccommodationOut(**to_out(far).model_dump(), kind="hotel"), *hits]

    run = await test_lodgings_draft._run(db_session, job, rid, search=Search())
    lodgings = DraftProposal.model_validate(run.proposal).stays[0].lodgings
    assert lodgings[0].check_place == "too_far"
    assert len(lodgings[0].alternatives) == 1
    assert lodgings[1].check_place is None


# --- reflow -----------------------------------------------------------------------------------


async def test_reflow_flags_a_far_new_stop(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, day, stops = await test_reflow._setup(make_actor, db_session)
    geo = FarGeocoder(far="Cafe")
    run = await test_reflow._reflow(
        a,
        db_session,
        llm,
        t,
        day,
        [
            reply(
                test_reflow.reflow_json(
                    [test_reflow.rs("Old one", keep=0), test_reflow.rs("Cafe", kind="food")]
                )
            )
        ],
        geo=geo,
    )
    got = ReflowProposal.model_validate(run.proposal).days[0].stops
    assert got[0].check_place is None
    assert got[1].check_place == "too_far" and len(got[1].alternatives) == 5
    assert len(geo.calls) == 1


# --- endpoint ---------------------------------------------------------------------------------


async def _geocoded_place(db: AsyncSession, name: str) -> str:
    """A shared provider place (has an external_ref), as the pipeline stores them."""
    place = Place(
        name=name,
        location=(-9.5, 38.78),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"test:{name}:{uuid.uuid4()}",
    )
    db.add(place)
    await db.commit()
    return str(place.id)


async def _flagged_run(a, db: AsyncSession, t: str, *, unresolved: bool = False):  # type: ignore[no-untyped-def]
    """A proposed draft run with a flagged stop (day 0, stop 0), a flagged stay and a flagged
    lodging, plus an unflagged stop. Returns (run id, alternative place ids, other place id)."""
    pid = await _geocoded_place(db, "Chosen")
    alt = [await _geocoded_place(db, f"Alt {i}") for i in range(2)]
    other = await _geocoded_place(db, "Unrelated")

    def alts(ids: list[str]) -> list[dict]:
        return [
            {
                "place_id": i,
                "name": f"Alt {n}",
                "longitude": -9.5,
                "latitude": 38.78,
                "country": "PT",
            }
            for n, i in enumerate(ids)
        ]

    proposal = {
        "days": [
            {
                "title": "D",
                "stops": [
                    {
                        "name": "Flagged",
                        "place_id": None if unresolved else pid,
                        "unresolved": unresolved,
                        "kind": "sight",
                        "check_place": "too_far",
                        "alternatives": alts(alt),
                    },
                    {"name": "Fine", "place_id": pid, "kind": "sight"},
                ],
            }
        ],
        "stays": [
            {
                "name": "Stay",
                "place_id": pid,
                "nights": 1,
                "check_place": "name_mismatch",
                "alternatives": alts(alt),
                "lodgings": [
                    {
                        "name": "Lodge",
                        "place_id": pid,
                        "first_night": 0,
                        "last_night": 0,
                        "check_place": "too_far",
                        "alternatives": alts(alt),
                    }
                ],
            }
        ],
        "assumptions": [],
        "issues": [],
    }
    run = await _make_run(a, db, t, proposal)
    return uuid.UUID(run["id"]), alt, other


async def _make_run(a, db, t, proposal):  # type: ignore[no-untyped-def]
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})
    assert r.status_code == 201, r.text
    run = r.json()
    assert await runs.set_proposed(db, uuid.UUID(run["id"]), proposal, "m1")
    return run


def _url(t: str, rid: uuid.UUID) -> str:
    return f"/api/trips/{t}/planner-runs/{rid}/pick-place"


async def test_pick_place_swaps_a_stop_and_clears_the_flag(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    rid, alt, _ = await _flagged_run(a, db_session, t)
    r = await a.patch(_url(t, rid), {"day_index": 0, "stop_index": 0, "place_id": alt[1]})
    assert r.status_code == 200, r.text
    stop = r.json()["proposal"]["days"][0]["stops"][0]
    assert stop["place_id"] == alt[1] and stop["name"] == "Alt 1"
    assert stop["check_place"] is None and stop["alternatives"] == []
    assert (stop["longitude"], stop["latitude"]) == (-9.5, 38.78) and not stop["unresolved"]
    # the stay and lodging stay flagged
    proposal = r.json()["proposal"]
    assert proposal["stays"][0]["check_place"] == "name_mismatch"
    got = await a.get(f"/api/trips/{t}/planner-runs/{rid}")
    assert got.json()["proposal"]["days"][0]["stops"][0]["place_id"] == alt[1]


async def test_pick_place_swaps_a_stay_and_a_lodging(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    rid, alt, _ = await _flagged_run(a, db_session, t)
    r = await a.patch(_url(t, rid), {"stay_index": 0, "place_id": alt[0]})
    assert r.status_code == 200, r.text
    stay = r.json()["proposal"]["stays"][0]
    assert stay["place_id"] == alt[0] and stay["check_place"] is None
    r = await a.patch(_url(t, rid), {"stay_index": 0, "lodging_index": 0, "place_id": alt[1]})
    assert r.status_code == 200, r.text
    lodging = r.json()["proposal"]["stays"][0]["lodgings"][0]
    assert lodging["place_id"] == alt[1] and lodging["check_place"] is None


async def test_pick_place_rejects_a_place_that_is_not_an_alternative(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    rid, _, other = await _flagged_run(a, db_session, t)
    body = {"day_index": 0, "stop_index": 0}
    assert (await a.patch(_url(t, rid), {**body, "place_id": other})).status_code == 422
    assert (await a.patch(_url(t, rid), {**body, "place_id": str(uuid.uuid4())})).status_code == 422
    # an unflagged item has no alternatives at all
    r = await a.patch(_url(t, rid), {"day_index": 0, "stop_index": 1, "place_id": other})
    assert r.status_code == 422
    got = await a.get(f"/api/trips/{t}/planner-runs/{rid}")
    assert got.json()["proposal"]["days"][0]["stops"][0]["check_place"] == "too_far"


@pytest.mark.parametrize(
    "body",
    [
        {"day_index": 5, "stop_index": 0},
        {"day_index": 0, "stop_index": 9},
        {"stay_index": 4},
        {"stay_index": 0, "lodging_index": 3},
        {"day_index": 0},
        {},
        {"day_index": 0, "stop_index": 0, "stay_index": 0},
    ],
)
async def test_pick_place_rejects_an_unknown_item(make_actor, db_session, body) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    rid, alt, _ = await _flagged_run(a, db_session, t)
    assert (await a.patch(_url(t, rid), {**body, "place_id": alt[0]})).status_code == 422


async def test_pick_place_needs_an_editor_and_the_own_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    v = await make_actor("v@example.com")
    o = await make_actor("o@example.com")
    t = await _trip(a)
    assert (await a.invite(t, "v@example.com", "viewer")).status_code in (200, 201)
    rid, alt, _ = await _flagged_run(a, db_session, t)
    body = {"day_index": 0, "stop_index": 0, "place_id": alt[0]}
    assert (await v.patch(_url(t, rid), body)).status_code == 403
    assert (await o.patch(_url(t, rid), body)).status_code == 404
    other = await _trip(o)
    assert (await o.patch(_url(other, rid), body)).status_code == 404
    assert (await a.patch(_url(t, uuid.uuid4()), body)).status_code == 404


async def test_pick_place_is_409_for_applied_and_discarded_runs(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    body_of = lambda alt: {"day_index": 0, "stop_index": 0, "place_id": alt[0]}  # noqa: E731
    rid, alt, _ = await _flagged_run(a, db_session, t)
    assert (await a.post(f"/api/trips/{t}/planner-runs/{rid}/discard")).status_code == 200
    assert (await a.patch(_url(t, rid), body_of(alt))).status_code == 409
    rid, alt, _ = await _flagged_run(a, db_session, t)
    assert (await a.post(f"/api/trips/{t}/planner-runs/{rid}/apply", {})).status_code == 200
    assert (await a.patch(_url(t, rid), body_of(alt))).status_code == 409


async def test_apply_ignores_an_unpicked_flag_but_not_an_unresolved_place(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    rid, _, _ = await _flagged_run(a, db_session, t)
    r = await a.post(f"/api/trips/{t}/planner-runs/{rid}/apply", {})
    assert r.status_code == 200, r.text
    days = await _days(a, t)
    assert [s["place"]["name"] for s in days[0]["stops"]] == ["Chosen", "Chosen"]

    rid, _, _ = await _flagged_run(a, db_session, t, unresolved=True)
    r = await a.post(f"/api/trips/{t}/planner-runs/{rid}/apply", {})
    assert r.status_code == 422
    run = await db_session.get(PlannerRun, rid)
    assert run is not None
    await db_session.refresh(run)
    assert run.status == "proposed"
