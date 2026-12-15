import json
import uuid
from datetime import UTC, date, datetime

import pytest
from sqlalchemy import func, select, update

from rumbo.assistant.prompts import SYSTEM_PROMPT
from rumbo.assistant.tools import ToolContext, run_tool
from rumbo.auth.models import User
from rumbo.bookings.models import Booking, TransportStatus
from rumbo.integrations.geocoding import GeocodedPlace, get_geocoder
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip, TripMember
from tests.helpers.ai import KEY
from tests.helpers.assistant import send_message
from tests.helpers.llm import reply, tool


async def _setup(db, user_email="a@example.com"):  # type: ignore[no-untyped-def]
    user = User(email=user_email)
    db.add(user)
    await db.flush()
    origin = Place(
        name="Berlin", location=(13.4, 52.5), country_code="DE", timezone="Europe/Berlin"
    )
    dest = Place(name="Tokyo", location=(139.7, 35.7), country_code="JP", timezone="Asia/Tokyo")
    db.add_all([origin, dest])
    await db.flush()
    trip = Trip(
        title="Japan",
        travel_style="city_trip",
        start_date=date(2026, 5, 1),
        end_date=date(2026, 5, 3),
        origin_place_id=origin.id,
    )
    db.add(trip)
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    days = [Day(trip_id=trip.id, position=i, title=f"D{i}") for i in range(3)]
    db.add_all(days)
    await db.flush()
    stop = Stop(day_id=days[2].id, position=0, place_id=dest.id, kind="sight")
    db.add(stop)
    await db.flush()
    return user, trip, days, origin, dest, stop


def _ctx(db, user, trip):  # type: ignore[no-untyped-def]
    return ToolContext(
        db=db,
        access=TripAccess(trip=trip, user=user, role="owner"),
        geocoder=None,  # type: ignore[arg-type]
    )


async def test_get_trip_returns_the_origin_name(db_session) -> None:
    user, trip, *_ = await _setup(db_session)
    r = await run_tool(_ctx(db_session, user, trip), "get_trip", {})
    assert not r.is_error
    assert json.loads(r.content)["origin"] == "Berlin"


async def test_get_trip_has_no_origin_key_without_origin(db_session) -> None:
    user, trip, *_ = await _setup(db_session)
    trip.origin_place_id = None
    await db_session.flush()
    r = await run_tool(_ctx(db_session, user, trip), "get_trip", {})
    assert "origin" not in json.loads(r.content)


async def test_get_day_returns_overnight_flight_rows_with_local_times(db_session) -> None:
    user, trip, days, origin, dest, _ = await _setup(db_session)
    db_session.add(
        Booking(
            trip_id=trip.id,
            type="flight",
            confirmation_code="SECRETCODE",
            price_minor=123456,
            currency="EUR",
            provider="SecretAir",
            details={"flight_number": "LH 716"},
            starts_at=datetime(2026, 5, 1, 20, 0, tzinfo=UTC),  # 22:00 Berlin
            ends_at=datetime(2026, 5, 2, 8, 0, tzinfo=UTC),  # 17:00 Tokyo
            start_place_id=origin.id,
            end_place_id=dest.id,
        )
    )
    await db_session.flush()
    ctx = _ctx(db_session, user, trip)
    r0 = await run_tool(ctx, "get_day", {"day_id": str(days[0].id)})
    rows = json.loads(r0.content)["transport"]
    assert len(rows) == 1
    assert rows[0]["kind"] == "flight" and rows[0]["number"] == "LH 716"
    assert rows[0]["from"] == "Berlin" and rows[0]["to"] == "Tokyo"
    assert rows[0]["departs"].startswith("2026-05-01T22:00") and "+02:00" in rows[0]["departs"]
    assert rows[0]["arrives"].startswith("2026-05-02T17:00") and "+09:00" in rows[0]["arrives"]
    assert rows[0]["overnight"] is True
    r1 = await run_tool(ctx, "get_day", {"day_id": str(days[1].id)})
    row1 = json.loads(r1.content)["transport"][0]
    assert row1["overnight"] is False
    r2 = await run_tool(ctx, "get_day", {"day_id": str(days[2].id)})
    assert json.loads(r2.content)["transport"] == []
    for banned in ("SECRETCODE", "123456", "SecretAir", "confirmation", "price"):
        assert banned not in r0.content + r1.content


async def test_get_day_ignores_other_trips_bookings(db_session) -> None:
    user, trip, days, origin, dest, _ = await _setup(db_session)
    _, other, *_rest = await _setup(db_session, "b@example.com")
    db_session.add(
        Booking(
            trip_id=other.id,
            type="flight",
            starts_at=datetime(2026, 5, 1, 8, 0, tzinfo=UTC),
            ends_at=datetime(2026, 5, 1, 10, 0, tzinfo=UTC),
            start_place_id=origin.id,
            end_place_id=dest.id,
        )
    )
    await db_session.flush()
    r = await run_tool(_ctx(db_session, user, trip), "get_day", {"day_id": str(days[0].id)})
    assert json.loads(r.content)["transport"] == []


async def test_get_route_leg_tolerates_origin_legs(db_session) -> None:
    user, trip, days, origin, dest, stop = await _setup(db_session)
    db_session.add(
        RouteLeg(
            trip_id=trip.id,
            from_stop_id=None,
            to_stop_id=stop.id,
            origin_end="start",
            mode="drive",
            distance_m=1000,
            duration_s=60,
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    r = await run_tool(
        _ctx(db_session, user, trip),
        "get_route_leg",
        {"from_stop_id": str(stop.id), "to_stop_id": str(stop.id)},
    )
    assert r.is_error  # no consecutive leg, but no crash on the null-stop leg


def test_prompt_says_transport_is_fixed() -> None:
    assert "transport" in SYSTEM_PROMPT.lower() and "overlap" in SYSTEM_PROMPT.lower()


# add_transport: the assistant books transport between stays and the trip origin

MARKER_EN = "Estimated times, replace them with your booking."
MARKER_DE = "Geschätzte Zeiten, ersetze sie durch deine Buchung."


def _city(name: str, ref: str, zone: str = "Asia/Shanghai") -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=116.4,
        latitude=39.9,
        address=name,
        country_code="CN",
        timezone=zone,
        category="city",
        external_ref=ref,
    )


class CityGeocoder:
    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        return [_city("Beijing", "osm:relation/1"), _city("Pingyao", "osm:relation/2")]


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        if block:
            name, data = block.split("\n", 1)
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def _chat(make_actor, db_session, llm, email="a@example.com"):  # type: ignore[no-untyped-def]
    """A dated trip with 20 days and no stays, a chat session and one place search turn."""
    a = await make_actor(email)
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    a.client._transport.app.dependency_overrides[get_geocoder] = lambda: CityGeocoder()
    body = {"title": "China", "travel_style": "backpacking", "start_date": "2027-05-01"}
    tid = (await a.post("/api/trips", {**body, "end_date": "2027-05-20"})).json()["id"]
    for _ in range(20):
        assert (await a.post(f"/api/trips/{tid}/days", {})).status_code == 201
    sid = (await a.post(f"/api/trips/{tid}/chat-sessions", {})).json()["id"]
    llm.script = [reply(tool("search_places", "s1", query="cities")), reply("Found.")]
    await send_message(a, sid, "find the cities")
    result = llm.requests[-1].messages[-1].content[0].content  # type: ignore[union-attr,index]
    data = json.loads(result.removeprefix("<tool_data>").removesuffix("</tool_data>"))
    ids = {p["name"]: p["place_id"] for p in data["places"]}
    return a, tid, sid, ids


async def _propose(a, llm, sid, ops):  # type: ignore[no-untyped-def]
    llm.script = [
        reply(tool("propose_changes", "p1", summary="Build the skeleton", ops=ops)),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "plan it"))
    card = next((d for n, d in events if n == "proposal"), None)
    last = llm.requests[-1].messages[-1].content[0]
    return card, getattr(last, "content", "")


def _stay(place, nights):  # type: ignore[no-untyped-def]
    return {"op": "add_stay", "place_id": place, "nights": nights}


def _train(frm, to, **extra):  # type: ignore[no-untyped-def]
    op = {
        "op": "add_transport",
        "mode": "train",
        "from_ref": frm,
        "to_ref": to,
        "departs_at": "2027-05-05T22:00",
        "arrives_at": "2027-05-06T07:30",
    }
    return {**op, **extra}


async def _two_stays(a, tid, ids):  # type: ignore[no-untyped-def]
    out = []
    for name, nights in (("Beijing", 5), ("Pingyao", 2)):
        r = await a.post(f"/api/trips/{tid}/stays", {"place_id": ids[name], "nights": nights})
        assert r.status_code == 201, r.text
        out.append(r.json())
    return out


async def _bookings(a, tid):  # type: ignore[no-untyped-def]
    return (await a.get(f"/api/trips/{tid}/bookings")).json()


_COMPARED = (
    "type",
    "provider",
    "starts_at",
    "ends_at",
    "start_place_id",
    "end_place_id",
    "timezone",
    "details",
    "source",
    "stop_id",
    "traveller_ids",
    "confirmation_code",
    "price_minor",
    "currency",
)


async def test_confirmed_add_transport_equals_a_rest_created_booking(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    op = _train(beijing["id"], pingyao["id"], carrier="China Railway")
    card, _ = await _propose(a, llm, sid, [op])
    assert card is not None and card["ops"][0]["op"] == "add_transport"
    assert await _bookings(a, tid) == []  # nothing written before confirm
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    made = await _bookings(a, tid)
    assert len(made) == 1
    rest = await a.post(
        f"/api/trips/{tid}/bookings",
        {
            "type": "train",
            "provider": "China Railway",
            "starts_at": "2027-05-05T22:00:00+08:00",
            "ends_at": "2027-05-06T07:30:00+08:00",
            "start_place_id": beijing["place_id"],
            "end_place_id": pingyao["place_id"],
        },
    )
    assert rest.status_code == 201, rest.text
    for key in _COMPARED:
        if key in ("starts_at", "ends_at"):  # the same instant, whatever offset is shown
            assert datetime.fromisoformat(made[0][key]) == datetime.fromisoformat(rest.json()[key])
        else:
            assert made[0][key] == rest.json()[key], key
    assert made[0]["source"] == "manual" and made[0]["details"] == {}


async def test_overnight_train_covers_that_night(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)

    async def uncovered() -> set[int]:
        issues = (await a.get(f"/api/trips/{tid}/feasibility")).json()
        return {i["params"]["day"] for i in issues if i["code"] == "no_overnight"}

    assert 5 in await uncovered()
    card, _ = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"])])
    assert card is not None
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    after = await uncovered()
    assert 5 not in after and 4 in after


async def test_estimated_times_set_the_marker_note_and_no_number(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    op = _train(beijing["id"], pingyao["id"], estimated=True)
    card, _ = await _propose(a, llm, sid, [op])
    assert card is not None
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    booking = (await _bookings(a, tid))[0]
    assert booking["details"] == {"note": MARKER_EN}
    assert "train_number" not in booking["details"]
    count = await db_session.scalar(select(func.count()).select_from(TransportStatus))
    assert count == 0


async def test_estimated_marker_is_in_the_users_language(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    user = (
        await db_session.execute(select(User).where(User.email == "a@example.com"))
    ).scalar_one()
    user.locale = "de"
    await db_session.commit()
    beijing, pingyao = await _two_stays(a, tid, ids)
    card, _ = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"], estimated=True)])
    assert card is not None
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    assert (await _bookings(a, tid))[0]["details"] == {"note": MARKER_DE}


async def test_flight_without_a_number_is_created_and_exact_times_have_no_note(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    op = _train(beijing["id"], pingyao["id"], mode="flight")
    card, _ = await _propose(a, llm, sid, [op])
    assert card is not None
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    booking = (await _bookings(a, tid))[0]
    assert booking["type"] == "flight" and booking["details"] == {}
    # REST still refuses a flight without a number
    rest = await a.post(f"/api/trips/{tid}/bookings", {"type": "flight", "details": {}})
    assert rest.status_code == 422


async def test_origin_is_an_endpoint(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, _ = await _two_stays(a, tid, ids)
    home = Place(
        name="Berlin",
        location=(13.4, 52.5),
        country_code="DE",
        timezone="Europe/Berlin",
        external_ref="osm:relation/9",
    )
    db_session.add(home)
    await db_session.flush()
    trip = await db_session.get(Trip, uuid.UUID(tid))
    assert trip is not None
    trip.origin_place_id = home.id
    await db_session.commit()
    op = _train("origin", beijing["id"], mode="flight", departs_at="2027-04-30T22:00")
    op["arrives_at"] = "2027-05-01T14:00"
    card, _ = await _propose(a, llm, sid, [op])
    assert card is not None
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    booking = (await _bookings(a, tid))[0]
    assert booking["start_place_id"] == str(home.id)
    assert booking["starts_at"].startswith("2027-04-30T20:00")  # 22:00 Berlin
    assert booking["ends_at"].startswith("2027-05-01T06:00")  # 14:00 Beijing


async def test_origin_endpoint_without_an_origin_is_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, _ = await _two_stays(a, tid, ids)
    card, result = await _propose(a, llm, sid, [_train("origin", beijing["id"])])
    assert card is None and "has no origin" in result


async def test_two_stays_and_a_transport_apply_in_order_in_one_transaction(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    ops = [_stay(ids["Beijing"], 5), _stay(ids["Pingyao"], 2), _train("op:0", "op:1")]
    card, _ = await _propose(a, llm, sid, ops)
    assert card is not None and [o["op"] for o in card["ops"]] == [
        "add_stay",
        "add_stay",
        "add_transport",
    ]
    assert await _bookings(a, tid) == []
    assert (await a.get(f"/api/trips/{tid}/stays")).json() == []
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    stays = (await a.get(f"/api/trips/{tid}/stays")).json()
    assert [s["nights"] for s in stays] == [5, 2]
    booking = (await _bookings(a, tid))[0]
    assert booking["start_place_id"] == stays[0]["place_id"]
    assert booking["end_place_id"] == stays[1]["place_id"]


async def test_transport_in_a_batch_may_only_reference_earlier_stay_ops(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    later = [_train("op:1", "op:2"), _stay(ids["Beijing"], 2), _stay(ids["Pingyao"], 2)]
    card, result = await _propose(a, llm, sid, later)
    assert card is None and "earlier add_stay" in result
    card, result = await _propose(a, llm, sid, [_stay(ids["Beijing"], 2), _train("op:0", "op:5")])
    assert card is None and "earlier add_stay" in result
    assert (await a.get(f"/api/trips/{tid}/stays")).json() == []


async def test_batch_with_a_day_level_op_is_refused(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    day = (await a.get(f"/api/trips/{tid}/days")).json()[0]
    rename = {"op": "rename_day", "day_id": day["id"], "title": "Go"}
    card, result = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"]), rename])
    assert card is None and "after the user confirmed" in result
    assert await _bookings(a, tid) == []


async def test_endpoint_outside_the_trip_is_refused(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, _ = await _two_stays(a, tid, ids)
    other = (await a.post("/api/trips", {"title": "Other", "travel_style": "road_trip"})).json()
    foreign = (
        await a.post(f"/api/trips/{other['id']}/stays", {"place_id": ids["Pingyao"], "nights": 2})
    ).json()
    for ref in (foreign["id"], str(uuid.uuid4()), "somewhere"):
        card, result = await _propose(a, llm, sid, [_train(beijing["id"], ref)])
        assert card is None and "not a stay of this trip" in result, ref
    assert await _bookings(a, tid) == []


async def test_same_endpoint_twice_is_refused(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, _ = await _two_stays(a, tid, ids)
    card, result = await _propose(a, llm, sid, [_train(beijing["id"], beijing["id"])])
    assert card is None and "must differ" in result


async def test_arrival_before_departure_is_refused(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    op = _train(beijing["id"], pingyao["id"], arrives_at="2027-05-05T21:00")
    card, result = await _propose(a, llm, sid, [op])
    assert card is None and "arrival must be after the departure" in result


async def test_departure_date_outside_the_trip_is_refused(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    far = _train(beijing["id"], pingyao["id"], departs_at="2027-06-10T08:00")
    far["arrives_at"] = "2027-06-10T12:00"
    card, result = await _propose(a, llm, sid, [far])
    assert card is None and "departure date is outside the trip" in result
    edge = _train(beijing["id"], pingyao["id"], departs_at="2027-04-30T08:00")
    edge["arrives_at"] = "2027-04-30T12:00"  # the day before the trip is allowed
    card, _ = await _propose(a, llm, sid, [edge])
    assert card is not None


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"departs_at": "2027-05-05 22:00"}, "add_transport.departs_at"),
        ({"departs_at": "2027-05-05T22:00:00+08:00"}, "add_transport.departs_at"),
        ({"arrives_at": "2027-13-06T07:30"}, "add_transport.arrives_at"),
        ({"arrives_at": "tomorrow"}, "add_transport.arrives_at"),
        ({"mode": "car"}, "add_transport.mode"),
        ({"train_number": "G123"}, "add_transport.train_number"),
        ({"flight_number": "LH 1"}, "add_transport.flight_number"),
        ({"carrier": "x" * 201}, "add_transport.carrier"),
        ({"note": "free text"}, "add_transport.note"),
    ],
)
async def test_add_transport_input_is_schema_validated(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, change, reason
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    card, result = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"], **change)])
    assert card is None and "Invalid arguments" in result and reason in result
    assert await _bookings(a, tid) == []


async def test_unknown_op_is_a_tool_error(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    # regression guard: an unknown op fails the union on the old code and on the new
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    op = _train(beijing["id"], pingyao["id"], op="add_transports")
    card, result = await _propose(a, llm, sid, [op])
    assert card is None and "add_transports" in result


async def test_add_transport_is_stale_when_a_stay_is_deleted_after_propose(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    card, _ = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"])])
    assert card is not None
    r = await a.delete(f"/api/trips/{tid}/stays/{pingyao['id']}?delete_days=true")
    assert r.status_code == 204, r.text
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409
    assert await _bookings(a, tid) == []


async def test_stale_batch_rolls_back_the_stays_too(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    ops = [_stay(ids["Beijing"], 5), _stay(ids["Pingyao"], 2), _train("op:0", "op:1")]
    card, _ = await _propose(a, llm, sid, ops)
    assert card is not None
    # the days change after the proposal: the stays would now take other days
    r = await a.post(f"/api/trips/{tid}/stays", {"place_id": ids["Pingyao"], "nights": 3})
    assert r.status_code == 201, r.text
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 409
    assert [s["nights"] for s in (await a.get(f"/api/trips/{tid}/stays")).json()] == [3]
    assert await _bookings(a, tid) == []


async def test_add_transport_confirm_needs_editor_and_membership(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    card, _ = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"])])
    assert card is not None
    outsider = await make_actor("out@example.com")
    assert (
        await outsider.post(f"/api/chat-messages/{card['message_id']}/confirm")
    ).status_code == 404
    uid = (
        await db_session.execute(select(User.id).where(User.email == "a@example.com"))
    ).scalar_one()
    member = await db_session.get(TripMember, (uuid.UUID(tid), uid))
    assert member is not None
    member.role = "viewer"
    await db_session.commit()
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 403
    member.role = "owner"
    await db_session.commit()
    assert await _bookings(a, tid) == []


async def test_get_trip_exposes_stay_places_zones_and_the_origin(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, _ = await _two_stays(a, tid, ids)
    home = Place(
        name="Berlin",
        location=(13.4, 52.5),
        country_code="DE",
        timezone="Europe/Berlin",
        external_ref="osm:relation/9",
    )
    db_session.add(home)
    await db_session.flush()
    trip = await db_session.get(Trip, uuid.UUID(tid))
    assert trip is not None
    trip.origin_place_id = home.id
    await db_session.commit()
    llm.script = [reply(tool("get_trip", "g1")), reply("done")]
    await send_message(a, sid, "overview")
    raw = llm.requests[-1].messages[-1].content[0].content  # type: ignore[union-attr,index]
    data = json.loads(raw.removeprefix("<tool_data>").removesuffix("</tool_data>"))
    first = data["stays"][0]
    assert first["id"] == beijing["id"] and first["timezone"] == "Asia/Shanghai"
    assert data["origin"] == "Berlin" and data["origin_timezone"] == "Europe/Berlin"


@pytest.mark.parametrize("forge", ["note_without_estimated", "estimated_without_note"])
async def test_forged_note_and_estimated_mismatch_is_stale_and_writes_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, forge
) -> None:
    from rumbo.assistant.models import ChatMessage

    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    estimated = forge == "estimated_without_note"
    card, _ = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"], estimated=True)])
    assert card is not None
    message = await db_session.get(ChatMessage, uuid.UUID(card["message_id"]))
    assert message is not None
    ops = [dict(o) for o in message.proposal["ops"]]  # type: ignore[index]
    if estimated:
        ops[0].pop("note")
    else:
        ops[0]["estimated"] = False
    forged = {**message.proposal, "ops": ops}  # type: ignore[dict-item]
    await db_session.execute(  # core update: the ORM guards the stored proposal
        update(ChatMessage).where(ChatMessage.id == message.id).values(proposal=forged)
    )
    await db_session.commit()
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text
    assert await _bookings(a, tid) == []


async def test_unusable_time_zone_is_a_tool_error_not_a_crash(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    place = await db_session.get(Place, uuid.UUID(pingyao["place_id"]))
    assert place is not None
    place.timezone = "Not/AZone"
    await db_session.commit()
    card, result = await _propose(a, llm, sid, [_train(beijing["id"], pingyao["id"])])
    assert card is None and "unusable time zone" in result


async def test_nonexistent_local_time_is_a_tool_error(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    place = await db_session.get(Place, uuid.UUID(beijing["place_id"]))
    assert place is not None
    place.timezone = "Europe/Berlin"
    await db_session.commit()
    op = _train(beijing["id"], pingyao["id"], departs_at="2027-03-28T02:30")
    op["arrives_at"] = "2027-03-28T20:00"
    card, result = await _propose(a, llm, sid, [op])  # the date check comes after the time
    assert card is None and "does not exist" in result


def test_estimated_note_exists_for_every_locale_and_is_an_allowed_value() -> None:
    from typing import get_args

    from rumbo.assistant.tools.proposals import ESTIMATED_NOTES, EstimatedNote
    from rumbo.common.locales import SUPPORTED_LOCALES

    assert set(ESTIMATED_NOTES) == set(SUPPORTED_LOCALES)
    assert set(ESTIMATED_NOTES.values()) == set(get_args(EstimatedNote))
