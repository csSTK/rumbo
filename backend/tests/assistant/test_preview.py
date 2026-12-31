"""GET /chat-messages/{id}/preview: a simulated, never persisted look at a pending proposal."""

import uuid

import pytest
from sqlalchemy import func, select

from rumbo.assistant.models import ChatMessage
from rumbo.auth.models import User
from rumbo.budget.models import Expense
from rumbo.config import get_settings
from rumbo.integrations.routing import RoutedLeg, RoutingError
from rumbo.trips.models import Day, Lodging, Place, RouteLeg, Stop, Trip, TripMember
from tests.helpers.assistant import know_places, setup_chat, store_proposal
from tests.helpers.routing import FakeRouter, _use


def url(mid: str, ops: str | None = None) -> str:
    return f"/api/chat-messages/{mid}/preview" + (f"?ops={ops}" if ops else "")


class SlowRouter(FakeRouter):
    """Every leg takes 3 hours."""

    async def route(self, origin, destination, profile, *, dimensions=None):  # type: ignore[no-untyped-def]
        await super().route(origin, destination, profile, dimensions=dimensions)
        return RoutedLeg(200_000, 3 * 3600, [origin, destination])


async def setup(make_actor, db, router=None, **trip):  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db, ai=False)
    router = router or FakeRouter()
    _use(a, router)
    patch = {"vehicle_profile": "car", **trip}
    assert (await a.patch(f"/api/trips/{tid}", patch)).status_code == 200
    await know_places(db, sid, other)
    return a, tid, d1, d2, s1, sid, place, other, router


def add_other(d, other) -> dict:  # type: ignore[type-arg]
    return {"op": "add_stop", "day_id": d["id"], "place_id": str(other.id)}


async def counts(db, tid) -> tuple[int, int, int, int]:  # type: ignore[no-untyped-def]
    db.expire_all()
    t = uuid.UUID(tid)
    stops = await db.scalar(select(func.count()).select_from(Stop))
    legs = await db.scalar(select(func.count()).select_from(RouteLeg).where(RouteLeg.trip_id == t))
    days = await db.scalar(select(func.count()).select_from(Day).where(Day.trip_id == t))
    version = await db.scalar(select(Trip.version).where(Trip.id == t))
    return stops, legs, days, version


async def test_summary_counts_minutes_and_map_data(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    r = await a.get(url(mid))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["mode"] == "drive" and body["unsimulated_op_indexes"] == []
    (day,) = body["days"]
    assert day["day_id"] == d1["id"] and day["day_number"] == 1
    assert (day["stops_before"], day["stops_after"]) == (1, 2)
    assert (day["minutes_before"], day["minutes_after"]) == (0, 10)  # FakeRouter: 600 s
    (line,) = day["route"]
    assert line["mode"] == "drive" and line["estimated"] is False and len(line["geometry"]) == 2
    (added,) = body["added_stops"]
    assert (added["name"], added["lat"], added["lon"]) == ("Sintra", 38.8, -9.4)
    assert added["day_id"] == d1["id"] and added["op_index"] == 0
    assert body["removed_stops"] == [] and body["moved_stops"] == []
    assert len(router.calls) == 1 and router.calls[0][2] == "car"


async def test_a_warning_is_added_and_one_is_cleared(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    router = FakeRouter()
    a, tid, d1, d2, s1, sid, place, other, _ = await setup(
        make_actor, db_session, router, max_drive_minutes_per_day=5
    )
    # Adding a 10 minute leg breaks the 5 minute limit.
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    day = (await a.get(url(mid))).json()["days"][0]
    assert [w["code"] for w in day["warnings_added"]] == ["drive_time_exceeded"]
    assert day["warnings_added"][0]["params"]["day"] == 1 and day["warnings_cleared"] == []
    # Store that leg for real, then a proposal that removes the stop clears the warning.
    second = (
        await a.post(f"/api/trips/{tid}/days/{d1['id']}/stops", {"place_id": str(other.id)})
    ).json()
    legs = await db_session.scalar(select(func.count()).select_from(RouteLeg))
    assert legs == 1
    mid = await store_proposal(db_session, sid, [{"op": "remove_stop", "stop_id": second["id"]}])
    day = (await a.get(url(mid))).json()["days"][0]
    assert [w["code"] for w in day["warnings_cleared"]] == ["drive_time_exceeded"]
    assert day["warnings_added"] == []
    assert (day["minutes_before"], day["minutes_after"]) == (10, 0)
    assert (day["stops_before"], day["stops_after"]) == (2, 1)


async def test_ops_query_selects_a_subset(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    ops = [
        {"op": "rename_day", "day_id": d2["id"], "title": "Beach"},
        add_other(d1, other),
        {"op": "remove_stop", "stop_id": s1["id"]},
    ]
    mid = await store_proposal(db_session, sid, ops)
    only_add = (await a.get(url(mid, "1"))).json()
    assert only_add["op_indexes"] == [1]
    assert [d["day_id"] for d in only_add["days"]] == [d1["id"]]
    assert len(only_add["added_stops"]) == 1 and only_add["removed_stops"] == []
    only_remove = (await a.get(url(mid, "2"))).json()
    assert [s["stop_id"] for s in only_remove["removed_stops"]] == [s1["id"]]
    assert only_remove["days"][0]["stops_after"] == 0 and only_remove["added_stops"] == []
    rename = (await a.get(url(mid, "0"))).json()
    assert rename["days"] == [] and rename["op_indexes"] == [0]
    both = (await a.get(url(mid, "2,1"))).json()
    assert both["op_indexes"] == [1, 2]
    assert both["days"][0]["stops_before"] == 1 and both["days"][0]["stops_after"] == 1


@pytest.mark.parametrize("ops", ["", "x", "1,1", "-1", "9", "0,,1"])
async def test_invalid_ops_query_is_422(make_actor, db_session, ops) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    r = await a.get(f"/api/chat-messages/{mid}/preview?ops={ops}")
    assert r.status_code == 422, r.text


async def test_moved_stop_reports_both_positions(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    mid = await store_proposal(
        db_session, sid, [{"op": "move_stop", "stop_id": s1["id"], "day_id": d2["id"]}]
    )
    body = (await a.get(url(mid))).json()
    (moved,) = body["moved_stops"]
    assert moved["stop_id"] == s1["id"] and moved["name"] == "Cabo"
    assert (moved["from_day_id"], moved["day_id"]) == (d1["id"], d2["id"])
    assert [d["day_id"] for d in body["days"]] == [d1["id"], d2["id"]]


async def test_nothing_is_written(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    # A stored leg that the removal retires in the simulation must survive.
    await a.post(f"/api/trips/{tid}/days/{d1['id']}/stops", {"place_id": str(other.id)})
    ops = [
        add_other(d2, other),
        {"op": "remove_stop", "stop_id": s1["id"]},
        {"op": "rename_day", "day_id": d1["id"], "title": "Renamed"},
        {"op": "move_stop", "stop_id": s1["id"], "day_id": d2["id"]},
    ]
    mid = await store_proposal(db_session, sid, ops[:3])
    before = await counts(db_session, tid)
    days_before = (await a.get(f"/api/trips/{tid}/days")).json()
    r = await a.get(url(mid))
    assert r.status_code == 200, r.text
    assert await counts(db_session, tid) == before
    assert (await a.get(f"/api/trips/{tid}/days")).json() == days_before
    live = await db_session.scalar(
        select(func.count()).select_from(RouteLeg).where(RouteLeg.deleted_at.is_(None))
    )
    assert live == 1
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(msg)
    assert msg is not None and msg.proposal_status == "pending" and msg.proposal_applied is None
    # Confirm still works afterwards.
    assert (await a.post(f"/api/chat-messages/{mid}/confirm")).status_code == 200


async def test_lodging_expense_and_checklist_ops_are_not_simulated_or_saved(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    expense = {
        "op": "add_expense",
        "category": "food",
        "amount_minor": 1000,
        "currency": "EUR",
        "spent_on": "2026-11-10",
    }
    lodging = {"op": "set_lodging", "place_id": str(place.id), "day_ids": [d1["id"]]}
    mixed = add_other(d1, other)
    checklist = {"op": "add_checklist_items", "items": [{"title": "Sunscreen"}]}
    for op in (expense, lodging, checklist):
        mid = await store_proposal(db_session, sid, [op])
        r = await a.get(url(mid))
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["days"] == [] and body["unsimulated_op_indexes"] == [0]
        status = await db_session.scalar(
            select(ChatMessage.proposal_status)
            .where(ChatMessage.id == uuid.UUID(mid))
            .execution_options(populate_existing=True)
        )
        assert status == "pending"
    for model in (Expense, Lodging):
        assert await db_session.scalar(select(func.count()).select_from(model)) == 0
    assert router.calls == []
    # Mixed with an itinerary op (confirm refuses such a proposal), the committing op is skipped.
    mid = await store_proposal(db_session, sid, [mixed, lodging])
    assert (await a.get(url(mid, "0"))).status_code == 200
    assert (await a.get(url(mid))).status_code == 409
    assert await db_session.scalar(select(func.count()).select_from(Lodging)) == 0


async def test_skeleton_ops_give_no_day_entries(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    city = Place(
        name="Porto",
        location=(-8.6, 41.15),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(city)
    await db_session.commit()
    await know_places(db_session, sid, city)
    stay = {"op": "add_stay", "place_id": str(city.id), "nights": 2}
    assert (await a.patch(f"/api/trips/{tid}", {"start_date": "2027-05-01"})).status_code == 200
    display = [{"code": "add_stay", "params": {"first": 1, "last": 2, "appended": 0}}]
    mid = await store_proposal(db_session, sid, [stay], display)
    before = await counts(db_session, tid)
    r = await a.get(url(mid))
    assert r.status_code == 200, r.text
    assert r.json()["days"] == [] and r.json()["unsimulated_op_indexes"] == [0]
    assert await counts(db_session, tid) == before


async def test_outsider_gets_404_and_viewer_may_read(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    outsider = await make_actor("o@example.com")
    assert (await outsider.get(url(mid))).status_code == 404
    uid = (
        await db_session.execute(select(User.id).where(User.email == "a@example.com"))
    ).scalar_one()
    member = await db_session.get(TripMember, (uuid.UUID(tid), uid))
    assert member is not None
    member.role = "viewer"
    await db_session.commit()
    r = await a.get(url(mid))
    assert r.status_code == 200 and len(r.json()["added_stops"]) == 1


async def test_stale_proposal_is_409_and_stays_pending(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    mid = await store_proposal(db_session, sid, [{"op": "remove_stop", "stop_id": s1["id"]}])
    assert (await a.delete(f"/api/trips/{tid}/stops/{s1['id']}")).status_code == 204
    assert (await a.get(url(mid))).status_code == 409
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(msg)
    assert msg is not None and msg.proposal_status == "pending"


async def test_answered_proposal_is_409(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    assert (await a.post(f"/api/chat-messages/{mid}/reject")).status_code == 200
    assert (await a.get(url(mid))).status_code == 409


async def test_route_cap_falls_back_to_straight_lines(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    stops = [
        Place(
            name=f"P{i}",
            location=(-9.3 + i * 0.01, 38.8),
            country_code="PT",
            timezone="Europe/Lisbon",
        )
        for i in range(12)
    ]
    db_session.add_all(stops)
    await db_session.commit()
    await know_places(db_session, sid, *stops)
    mid = await store_proposal(db_session, sid, [add_other(d1, p) for p in stops])
    body = (await a.get(url(mid))).json()
    assert len(router.calls) == 10
    (day,) = body["days"]
    assert len(day["route"]) == 12
    assert sum(line["estimated"] for line in day["route"]) == 2
    assert day["minutes_after"] > 10 * 10  # ten routed legs plus two estimated ones


async def test_router_errors_fall_back_to_straight_line(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    router = FakeRouter()
    router.error = RoutingError("down")
    a, tid, d1, d2, s1, sid, place, other, _ = await setup(make_actor, db_session, router)
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    r = await a.get(url(mid))
    assert r.status_code == 200, r.text
    (day,) = r.json()["days"]
    (line,) = day["route"]
    assert line["estimated"] is True and line["geometry"] == [[-9.5, 38.78], [-9.4, 38.8]]
    assert day["minutes_after"] > 0


async def test_slow_leg_changes_minutes_and_warns(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, _ = await setup(
        make_actor, db_session, SlowRouter(), max_drive_minutes_per_day=120
    )
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    (day,) = (await a.get(url(mid))).json()["days"]
    assert day["minutes_after"] == 180
    assert [w["code"] for w in day["warnings_added"]] == ["drive_time_exceeded"]


async def test_city_trip_uses_walking(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(
        make_actor, db_session, travel_style="city_trip", vehicle_profile=None
    )
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    body = (await a.get(url(mid))).json()
    assert body["mode"] == "walk"
    assert router.calls[0][2] == "foot"
    assert body["days"][0]["route"][0]["mode"] == "walk"


async def test_rate_limit_is_429(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    base = a.app.dependency_overrides[get_settings]()
    limited = base.model_copy(update={"assistant_preview_rate_limit": 2})
    a.app.dependency_overrides[get_settings] = lambda: limited
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    assert (await a.get(url(mid))).status_code == 200
    assert (await a.get(url(mid))).status_code == 200
    r = await a.get(url(mid))
    assert r.status_code == 429 and "retry-after" in r.headers
    assert len(router.calls) == 2


@pytest.mark.parametrize("role", ["editor", "viewer"])
async def test_other_member_cannot_preview_my_proposal(make_actor, db_session, role) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    mid = await store_proposal(db_session, sid, [add_other(d1, other)])
    b = await make_actor("b@example.com")
    assert (await a.invite(tid, "b@example.com", role)).status_code == 201
    assert (await b.get(url(mid))).status_code == 404
    assert router.calls == []


async def test_non_dict_stored_op_is_409_on_preview_and_stays_pending(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    ops = [{"op": "rename_day", "day_id": d2["id"], "title": "Beach"}, "not an op"]
    mid = await store_proposal(db_session, sid, ops)
    assert (await a.get(url(mid))).status_code == 409
    assert (await a.get(url(mid, "0,1"))).status_code == 409
    confirm = await a.post(f"/api/chat-messages/{mid}/confirm")
    assert confirm.status_code == 409  # same status as confirm
    ok = await store_proposal(db_session, sid, ops)
    assert (await a.get(url(ok, "0"))).status_code == 200  # the valid op alone still previews


async def test_preview_of_a_shrink_with_moves_simulates_the_moves(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other, router = await setup(make_actor, db_session)
    other.external_ref = "osm:preview-stay"
    await db_session.commit()
    for _ in range(2):  # the first stay takes the two setup days, the second appends days 3-4
        r = await a.post(f"/api/trips/{tid}/stays", {"place_id": str(other.id), "nights": 2})
        assert r.status_code == 201, r.text
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    r = await a.post(f"/api/trips/{tid}/days/{days[3]['id']}/stops", {"place_id": str(place.id)})
    stop = r.json()
    ops = [
        {"op": "set_stay_nights", "stay_id": days[3]["stay_id"], "nights": 1},
        {"op": "move_stop", "stop_id": stop["id"], "day_id": days[2]["id"]},
    ]
    display = [
        {"code": "set_stay_nights_shrinks", "params": {"old": 2, "listed_stops": [stop["id"]]}},
        {"code": "move_stop", "params": {"day": 3, "from_day": 4, "shrink_op": 0}},
    ]
    mid = await store_proposal(db_session, sid, ops, display)
    body = (await a.get(url(mid))).json()
    assert body["unsimulated_op_indexes"] == [0]
    assert [m["stop_id"] for m in body["moved_stops"]] == [stop["id"]]
    assert (await a.get(url(mid, "0"))).status_code == 200
    assert (await a.get(url(mid, "1"))).status_code == 422
