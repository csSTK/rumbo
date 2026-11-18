import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner import runs
from rumbo.planner.models import PlannerRun
from rumbo.trips.models import Stop
from tests.helpers.trips import _day, _days, _place, _stop, _trip


def _proposal(place: str | None, days: int = 2, unresolved_in: int | None = None) -> dict:
    out = []
    for i in range(days):
        stops = [
            {
                "name": f"Spot {i}",
                "place_id": place,
                "unresolved": place is None,
                "kind": "sight",
                "duration_minutes": 60,
                "reason": "Pretty",
            },
            {
                "name": f"Camp {i}",
                "place_id": place,
                "unresolved": place is None,
                "kind": "sleep",
                "duration_minutes": None,
                "reason": "Sleep",
            },
        ]
        if unresolved_in == i:
            stops[0].update(place_id=None, unresolved=True)
        out.append({"title": f"Day {i}", "notes": None, "stops": stops})
    return {"days": out, "assumptions": ["Van"], "issues": []}


async def _run(a, db: AsyncSession, t: str, proposal: dict | None) -> dict:  # type: ignore[no-untyped-def]
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "10 days Portugal by van"})
    assert r.status_code == 201, r.text
    run = r.json()
    if proposal is not None:
        assert await runs.set_proposed(db, uuid.UUID(run["id"]), proposal, "m1")
    return run


async def test_create_rejects_kind_without_pipeline(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    r = await a.post(f"/api/trips/{t}/planner-runs", {"kind": "feasibility", "prompt": "x"})
    assert r.status_code == 422
    assert (await a.get(f"/api/trips/{t}/planner-runs")).json() == []


async def test_create_stores_running_run_and_list_get(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    run = await _run(a, db_session, t, None)
    assert run["status"] == "running" and run["kind"] == "draft"
    assert run["prompt"] == "10 days Portugal by van" and run["proposal"] is None
    r = await a.get(f"/api/trips/{t}/planner-runs")
    assert [x["id"] for x in r.json()] == [run["id"]]
    assert (await a.get(f"/api/trips/{t}/planner-runs/{run['id']}")).json()["id"] == run["id"]
    assert (await a.get(f"/api/trips/{t}/planner-runs/{uuid.uuid4()}")).status_code == 404


async def test_roles_and_isolation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    v = await make_actor("v@example.com")
    o = await make_actor("o@example.com")
    t = await _trip(a)
    r = await a.invite(t, "v@example.com", "viewer")
    assert r.status_code in (200, 201), r.text
    run = await _run(a, db_session, t, None)
    assert (await v.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})).status_code == 403
    assert (await v.get(f"/api/trips/{t}/planner-runs")).status_code == 200
    assert (await v.get(f"/api/trips/{t}/planner-runs/{run['id']}")).status_code == 200
    assert (await v.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})).status_code == 403
    assert (await v.post(f"/api/trips/{t}/planner-runs/{run['id']}/discard")).status_code == 403
    assert (await o.get(f"/api/trips/{t}/planner-runs")).status_code == 404
    assert (await o.get(f"/api/trips/{t}/planner-runs/{run['id']}")).status_code == 404
    other = await _trip(o)
    assert (await o.get(f"/api/trips/{other}/planner-runs/{run['id']}")).status_code == 404


async def test_hooks_set_proposed_and_failed_only_from_running(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place))
    rid = uuid.UUID(run["id"])
    got = (await a.get(f"/api/trips/{t}/planner-runs/{run['id']}")).json()
    assert got["status"] == "proposed" and got["model"] == "m1"
    assert len(got["proposal"]["days"]) == 2
    assert not await runs.set_failed(db_session, rid, "late")
    assert not await runs.set_proposed(db_session, rid, _proposal(place), "m2")
    failed = await _run(a, db_session, t, None)
    assert await runs.set_failed(
        db_session, uuid.UUID(failed["id"]), "provider down", "ai_unavailable"
    )
    g = (await a.get(f"/api/trips/{t}/planner-runs/{failed['id']}")).json()
    assert g["status"] == "failed" and g["error"] == "provider down"
    assert g["error_code"] == "ai_unavailable"
    assert got["error_code"] is None


async def test_set_proposed_rejects_invalid_proposal(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    run = await _run(a, db_session, t, None)
    bad = {"days": [{"title": "x", "stops": [{"name": "n", "kind": "bogus"}]}]}
    try:
        await runs.set_proposed(db_session, uuid.UUID(run["id"]), bad, "m")
    except runs.InvalidProposal:
        pass
    else:
        raise AssertionError("expected InvalidProposal")
    # place_id set but flagged unresolved is inconsistent
    inc = _proposal(str(uuid.uuid4()))
    inc["days"][0]["stops"][0]["unresolved"] = True
    try:
        await runs.set_proposed(db_session, uuid.UUID(run["id"]), inc, "m")
    except runs.InvalidProposal:
        pass
    else:
        raise AssertionError("expected InvalidProposal")
    assert (await db_session.get(PlannerRun, uuid.UUID(run["id"]))).status == "running"  # type: ignore[union-attr]


async def test_apply_all_appends_after_existing_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    existing = await _day(a, t, title="Mine")
    await _stop(a, t, existing["id"], place)
    run = await _run(a, db_session, t, _proposal(place))
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "applied" and r.json()["applied_days"] == [0, 1]
    days = await _days(a, t)
    assert [d["title"] for d in days] == ["Mine", "Day 0", "Day 1"]
    assert [d["position"] for d in days] == [0, 1, 2]
    assert [s["kind"] for s in days[1]["stops"]] == ["sight", "sleep"]
    assert days[1]["stops"][0]["duration_minutes"] == 60
    assert len(days[0]["stops"]) == 1


async def test_apply_twice_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place))
    url = f"/api/trips/{t}/planner-runs/{run['id']}/apply"
    assert (await a.post(url, {})).status_code == 200
    assert (await a.post(url, {})).status_code == 409
    assert (await a.post(url, {"days": [0]})).status_code == 409
    assert len(await _days(a, t)) == 2


async def test_apply_per_day_tracks_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place, days=3))
    url = f"/api/trips/{t}/planner-runs/{run['id']}/apply"
    r = await a.post(url, {"days": [1]})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "proposed" and r.json()["applied_days"] == [1]
    assert [d["title"] for d in await _days(a, t)] == ["Day 1"]
    assert (await a.post(url, {"days": [1]})).status_code == 409
    assert (await a.post(url, {"days": [0, 1]})).status_code == 409
    assert (await a.post(url, {"days": [5]})).status_code == 422
    assert (await a.post(url, {"days": []})).status_code == 422
    r = await a.post(url, {})  # all remaining days
    assert r.status_code == 200 and r.json()["status"] == "applied"
    assert [d["title"] for d in await _days(a, t)] == ["Day 1", "Day 0", "Day 2"]
    assert (await a.post(url, {})).status_code == 409


async def test_apply_last_remaining_day_marks_applied(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place, days=2))
    url = f"/api/trips/{t}/planner-runs/{run['id']}/apply"
    await a.post(url, {"days": [0]})
    r = await a.post(url, {"days": [1]})
    assert r.json()["status"] == "applied" and r.json()["applied_days"] == [0, 1]


async def test_unresolved_stops_cannot_be_applied(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place, days=2, unresolved_in=0))
    url = f"/api/trips/{t}/planner-runs/{run['id']}/apply"
    r = await a.post(url, {})
    assert r.status_code == 422 and "unresolved" in r.text
    assert (await a.post(url, {"days": [0]})).status_code == 422
    assert await _days(a, t) == []  # nothing written, not even the clean day
    r = await a.post(url, {"days": [1]})  # the fully resolved day still applies
    assert r.status_code == 200 and r.json()["status"] == "proposed"
    assert [d["title"] for d in await _days(a, t)] == ["Day 1"]


async def test_apply_unknown_place_rolls_everything_back(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    p = _proposal(place, days=2)
    p["days"][1]["stops"][1]["place_id"] = str(uuid.uuid4())  # not in the places table
    run = await _run(a, db_session, t, p)
    url = f"/api/trips/{t}/planner-runs/{run['id']}/apply"
    assert (await a.post(url, {})).status_code == 422
    assert await _days(a, t) == []
    got = (await a.get(f"/api/trips/{t}/planner-runs/{run['id']}")).json()
    assert got["status"] == "proposed" and got["applied_days"] == []


async def test_apply_requires_proposed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    run = await _run(a, db_session, t, None)
    assert (await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})).status_code == 409


async def test_discard_leaves_trip_unchanged(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t, title="Mine")
    await _stop(a, t, d["id"], place)
    before = await _days(a, t)
    run = await _run(a, db_session, t, _proposal(place))
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/discard")
    assert r.status_code == 200 and r.json()["status"] == "discarded"
    assert await _days(a, t) == before
    assert (await db_session.scalar(select(Stop.id).where(Stop.deleted_at.is_not(None)))) is None
    assert (await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/discard")).status_code == 409
    assert (await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})).status_code == 409
    assert await _days(a, t) == before


async def test_cannot_discard_applied_run(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place))
    await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})
    assert (await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/discard")).status_code == 409


async def test_trip_delete_cascades_runs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    run = await _run(a, db_session, t, None)
    from sqlalchemy import delete

    from rumbo.trips.models import Trip

    await db_session.execute(delete(Trip).where(Trip.id == uuid.UUID(t)))
    assert await db_session.get(PlannerRun, uuid.UUID(run["id"])) is None


async def test_apply_routes_at_most_the_cap_and_leaves_rest_uncomputed(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.trips import legs as legs_module
    from tests.helpers.routing import FakeRouter, _use

    monkeypatch.setattr(legs_module, "MAX_RECOMPUTE_PER_CALL", 2)
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, vehicle_profile="car")
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place, days=3))  # 6 stops, 5 pairs
    router.calls.clear()
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})
    assert r.status_code == 200, r.text
    assert len(router.calls) == 2
    legs = (await a.get(f"/api/trips/{t}/legs")).json()
    assert [leg["status"] for leg in legs].count("computed") == 2
    assert [leg["status"] for leg in legs].count("uncomputed") == 3


async def test_reflow_run_stores_and_exposes_day_id(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    d = await _day(a, t, title="Messy")
    r = await a.post(f"/api/trips/{t}/planner-runs", {"kind": "reflow", "day_id": d["id"]})
    assert r.status_code == 201, r.text
    assert r.json()["day_id"] == d["id"]
    listed = (await a.get(f"/api/trips/{t}/planner-runs")).json()
    assert [x["day_id"] for x in listed] == [d["id"]]
    draft = await _run(a, db_session, t, None)
    assert draft["day_id"] is None


async def test_viewer_cannot_discard_failed_run(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    v = await make_actor("v@example.com")
    t = await _trip(a)
    r = await a.invite(t, "v@example.com", "viewer")
    assert r.status_code in (200, 201), r.text
    run = await _run(a, db_session, t, None)
    assert await runs.set_failed(
        db_session, uuid.UUID(run["id"]), "provider down", "ai_unavailable"
    )
    assert (await v.post(f"/api/trips/{t}/planner-runs/{run['id']}/discard")).status_code == 403
    assert (await a.get(f"/api/trips/{t}/planner-runs/{run['id']}")).json()["status"] == "failed"


async def test_failed_run_can_be_discarded(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    run = await _run(a, db_session, t, None)
    assert await runs.set_failed(
        db_session, uuid.UUID(run["id"]), "provider down", "ai_unavailable"
    )
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/discard")
    assert r.status_code == 200 and r.json()["status"] == "discarded"
    assert (await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/discard")).status_code == 409
