import json
import uuid
from datetime import UTC, datetime, time
from decimal import Decimal

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from rumbo.bookings.models import Booking
from rumbo.budget.models import Expense
from rumbo.checklist.models import ChecklistItem
from rumbo.journal.models import JournalEntry, JournalPhoto, TripTrack
from rumbo.notes.models import PrivateNote
from rumbo.polls.models import Poll, PollOption
from rumbo.trips.models import (
    Day,
    DayAbsence,
    Lodging,
    Place,
    Stay,
    Stop,
    Trip,
    TripMember,
)
from rumbo.trips.snapshot import build_snapshot, summarize
from rumbo.trips.snapshot_schemas import TripSnapshot
from rumbo.wishlist.models import WishlistItem
from tests.helpers.trips import _trip

SECRETS = [
    "STAYNOTE-secret",
    "BOOKING-marker",
    "EXPENSE-marker",
    "JOURNAL-marker",
    "PHOTO-caption-marker",
    "POLL-marker",
    "PRIVNOTE-day-marker",
    "PRIVNOTE-stop-marker",
    "PRIVITEM-owner",
    "PRIVITEM-member",
    "fuelrate-marker",
    "DELLODGING-marker",
    "DEADLODGING-marker",
    "DEADPLACE-marker",
    "WLGONE-marker",
]


def _place(name: str, lon: float = -9.1, lat: float = 38.7, **kw) -> Place:  # type: ignore[no-untyped-def]
    return Place(
        name=name,
        location=(lon, lat),
        country_code="PT",
        timezone="Europe/Lisbon",
        address="ADDRESS-marker",
        opening_hours="OPENING-marker",
        **kw,
    )


async def _uid(actor) -> uuid.UUID:  # type: ignore[no-untyped-def]
    return uuid.UUID((await actor.get("/api/auth/me")).json()["id"])


async def _world(make_actor, db):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    member = await make_actor("member@example.com")
    t = uuid.UUID(
        await _trip(
            owner,
            start_date="2027-05-01",
            end_date="2027-05-03",
            vehicle_profile="car",
            max_drive_minutes_per_day=300,
        )
    )
    oid, mid = await _uid(owner), await _uid(member)
    db.add(TripMember(trip_id=t, user_id=mid, role="editor"))
    trip = await db.get(Trip, t)
    trip.vehicle_height_m = Decimal("3.10")
    trip.vehicle_weight_t = Decimal("3.5")
    trip.fuel_consumption_per_100 = Decimal("8.50")
    trip.fuel_price = Decimal("1.7500")
    trip.fuel_price_currency = "EUR"
    trip.fuel_price_trip = Decimal("1.234567")  # server-owned, never in a payload
    trip.fuel_price_rate_date = datetime(2027, 1, 1).date()
    lisbon = _place("Lisbon", bbox=None)
    lisbon.bbox = (-9.3, 38.6, -9.0, 38.8)
    porto = _place("Porto", -8.6, 41.1, external_ref="osm:node:77", category="city")
    hotel = _place("Hotel Sol", -9.14, 38.71)
    home = _place("Home", 8.5, 47.3)
    gone = _place("Gone place", -7.0, 37.0)
    spot = _place("Spot", -9.2, 38.9)
    db.add_all([lisbon, porto, hotel, home, gone, spot])
    await db.flush()
    trip.destination_place_id = lisbon.id
    trip.origin_place_id = home.id
    s1 = Stay(trip_id=t, place_id=lisbon.id, position=0, nights=1, notes="STAYNOTE-secret")
    s2 = Stay(trip_id=t, place_id=porto.id, position=1, nights=2)
    s_del = Stay(trip_id=t, place_id=gone.id, position=2, nights=1, deleted_at=datetime.now(UTC))
    lodging = Lodging(trip_id=t, place_id=hotel.id, notes="doorcode-4711-marker")
    dead_place = _place("DEADPLACE-marker", -7.5, 37.5)
    dead_place.deleted_at = datetime.now(UTC)
    db.add(dead_place)
    await db.flush()
    lodging_deleted = Lodging(
        trip_id=t, place_id=hotel.id, notes="DELLODGING-marker", deleted_at=datetime.now(UTC)
    )
    lodging_dead_place = Lodging(trip_id=t, place_id=dead_place.id, notes="DEADLODGING-marker")
    db.add_all([s1, s2, s_del, lodging, lodging_deleted, lodging_dead_place])
    await db.flush()
    book = Booking(trip_id=t, type="accommodation", provider="BOOKING-marker", source="manual")
    db.add(book)
    await db.flush()
    lodging.booking_id = book.id
    d1 = Day(trip_id=t, position=0, title="Arrive", notes="day note one", stay_id=s1.id)
    d2 = Day(trip_id=t, position=1, title="Go north", notes=None, stay_id=s2.id)
    d_del = Day(trip_id=t, position=2, title="Deleted day", deleted_at=datetime.now(UTC))
    db.add_all([d1, d2, d_del])
    await db.flush()
    d1.lodging_id = lodging.id
    d2.lodging_id = lodging_deleted.id
    a = Stop(day_id=d1.id, position=0, place_id=lisbon.id, kind="sight", notes="stop note a")
    b = Stop(
        day_id=d1.id,
        position=1,
        place_id=hotel.id,
        kind="sleep",
        planned_arrival=time(18, 0),
        duration_minutes=60,
    )
    c = Stop(day_id=d2.id, position=0, place_id=porto.id, kind="food")
    x_del = Stop(
        day_id=d1.id, position=2, place_id=spot.id, kind="other", deleted_at=datetime.now(UTC)
    )
    db.add_all([a, b, c, x_del])
    await db.flush()
    d1.overnight_stop_id = b.id
    # Excluded kinds.
    db.add_all(
        [
            Expense(
                trip_id=t,
                paid_by_user_id=oid,
                category="food",
                amount_minor=100,
                currency="EUR",
                amount_trip_minor=100,
                fx_rate=Decimal(1),
                spent_on=datetime(2027, 5, 1).date(),
                note="EXPENSE-marker",
                split_method="none",
            ),
            JournalEntry(day_id=d1.id, author_user_id=oid, text="JOURNAL-marker"),
            JournalPhoto(
                day_id=d1.id,
                uploader_user_id=oid,
                storage_key="k/photo",
                thumb_key="k/thumb",
                width=10,
                height=10,
                caption="PHOTO-caption-marker",
                content_type="image/jpeg",
            ),
            TripTrack(day_id=d1.id, geometry=[(-9.0, 38.0), (-9.1, 38.1)], point_count=2),
            DayAbsence(trip_id=t, day_id=d1.id, user_id=mid),
            PrivateNote(trip_id=t, author_user_id=oid, day_id=d1.id, text="PRIVNOTE-day-marker"),
            PrivateNote(trip_id=t, author_user_id=mid, stop_id=a.id, text="PRIVNOTE-stop-marker"),
        ]
    )
    poll = Poll(trip_id=t, day_id=d1.id, created_by_user_id=oid, question="POLL-marker")
    db.add(poll)
    await db.flush()
    db.add(PollOption(poll_id=poll.id, place_id=spot.id, position=0))
    # Checklist: shared items in shared order, private items of both members, a deleted one.
    db.add_all(
        [
            ChecklistItem(trip_id=t, title="Tent", category="camping", quantity=2, position=0),
            ChecklistItem(trip_id=t, title="Passport", category="documents", position=1),
            ChecklistItem(
                trip_id=t,
                title="PRIVITEM-owner",
                position=0,
                private_user_id=oid,
                assignee_user_id=oid,
            ),
            ChecklistItem(
                trip_id=t,
                title="PRIVITEM-member",
                position=0,
                private_user_id=mid,
                assignee_user_id=mid,
            ),
            ChecklistItem(
                trip_id=t, title="Deleted item", position=2, deleted_at=datetime.now(UTC)
            ),
        ]
    )
    db.add_all(
        [
            WishlistItem(
                trip_id=t, place_id=porto.id, position=0, note="try port", category="food"
            ),
            WishlistItem(trip_id=t, place_id=spot.id, position=1),
            WishlistItem(trip_id=t, place_id=hotel.id, position=2, deleted_at=datetime.now(UTC)),
            WishlistItem(trip_id=t, place_id=dead_place.id, position=3, note="WLGONE-marker"),
        ]
    )
    await db.flush()
    return trip, {"lisbon": lisbon, "porto": porto, "hotel": hotel, "home": home}


def _dump(snap: TripSnapshot) -> str:
    return json.dumps(snap.model_dump(mode="json"))


async def test_member_snapshot_has_the_decision_parts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, trip, "member")
    assert snap.schema_version == 1
    assert snap.trip.title == "Portugal" and snap.trip.travel_style == "road_trip"
    assert snap.trip.vehicle_profile == "car" and snap.trip.max_drive_minutes_per_day == 300
    assert snap.trip.vehicle_height_m == Decimal("3.10")
    assert snap.trip.vehicle_weight_t == Decimal("3.5")
    assert snap.trip.fuel_consumption_per_100 == Decimal("8.50")
    assert snap.trip.fuel_price == Decimal("1.7500") and snap.trip.fuel_price_currency == "EUR"
    by_key = {p.key: p for p in snap.places}
    assert by_key[snap.destination or ""].name == "Lisbon"
    assert by_key[snap.destination or ""].bbox == (-9.3, 38.6, -9.0, 38.8)
    assert by_key[snap.origin or ""].name == "Home"
    assert [(by_key[s.place].name, s.nights) for s in snap.stays] == [("Lisbon", 1), ("Porto", 2)]
    assert [(lod.place, lod.notes) for lod in snap.lodgings] == [
        (next(k for k, p in by_key.items() if p.name == "Hotel Sol"), "doorcode-4711-marker")
    ]
    assert [d.title for d in snap.days] == ["Arrive", "Go north"]
    d1, d2 = snap.days
    assert d1.notes == "day note one" and d1.stay == 0 and d2.stay == 1
    assert d1.lodging == snap.lodgings[0].key and d2.lodging is None
    assert len(snap.lodgings) == 1  # deleted lodging and lodging at a deleted place dropped
    assert [s.kind for s in d1.stops] == ["sight", "sleep"]
    assert d1.stops[0].notes == "stop note a" and d1.overnight_stop == 1
    assert d1.stops[1].planned_arrival == time(18, 0) and d1.stops[1].duration_minutes == 60
    assert [(i.title, i.category, i.quantity) for i in snap.packing] == [
        ("Tent", "camping", 2),
        ("Passport", "documents", None),
    ]
    assert [(by_key[w.place].name, w.note, w.category) for w in snap.wishlist] == [
        ("Porto", "try port", "food"),
        ("Spot", None, None),
    ]
    assert by_key[next(k for k, p in by_key.items() if p.name == "Porto")].external_ref == (
        "osm:node:77"
    )


async def test_member_snapshot_excludes_every_other_kind(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    for profile in ("member", "public"):
        text = _dump(
            await build_snapshot(
                db_session, trip, profile, include_origin=True, include_wishlist=True
            )  # type: ignore[arg-type]
        )
        for secret in SECRETS + ["ADDRESS-marker", "OPENING-marker", "Deleted", "Gone place"]:
            assert secret not in text, (profile, secret)
        assert "fuel_price_trip" not in text and "1.234567" not in text
        assert "owner@example.com" not in text and "member@example.com" not in text
    member = _dump(await build_snapshot(db_session, trip, "member"))
    assert "doorcode-4711-marker" in member  # lodging notes are a member part
    assert "doorcode-4711-marker" not in _dump(await build_snapshot(db_session, trip, "public"))
    assert str(trip.id) not in member and "created_at" not in member and "position" not in member


async def test_public_snapshot_has_no_notes_packing_or_fuel(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, trip, "public")
    text = _dump(snap)
    for note in ["day note one", "stop note a", "doorcode-4711-marker", "STAYNOTE-secret"]:
        assert note not in text
    assert snap.packing == []
    assert snap.trip.vehicle_height_m == Decimal("3.10")  # camper dims stay
    assert snap.trip.fuel_consumption_per_100 is None
    assert snap.trip.fuel_price is None and snap.trip.fuel_price_currency is None
    assert all(d.notes is None for d in snap.days)
    assert all(s.notes is None for d in snap.days for s in d.stops)
    assert all(lod.notes is None for lod in snap.lodgings)
    assert snap.days[0].lodging == snap.lodgings[0].key  # structure stays


async def test_public_origin_and_wishlist_follow_the_link_flags(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    off = await build_snapshot(db_session, trip, "public")
    assert off.origin is None and off.wishlist == []
    assert "Home" not in {p.name for p in off.places}
    on = await build_snapshot(
        db_session, trip, "public", include_origin=True, include_wishlist=True
    )
    names = {p.key: p.name for p in on.places}
    assert on.origin is not None and names[on.origin] == "Home"
    assert [names[w.place] for w in on.wishlist] == ["Porto", "Spot"]


async def test_origin_with_soft_deleted_place_is_left_out(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, places = await _world(make_actor, db_session)
    places["home"].deleted_at = datetime.now(UTC)
    places["lisbon"].deleted_at = datetime.now(UTC)
    await db_session.flush()
    snap = await build_snapshot(db_session, trip, "member")
    assert snap.origin is None and snap.destination is None
    assert "Lisbon" not in {p.name for p in snap.places if p.key in {s.place for s in snap.stays}}
    assert [s.nights for s in snap.stays] == [2]  # the stay at the deleted place is gone
    assert snap.days[0].stay is None and snap.days[1].stay == 0  # indexes remapped


async def test_stops_at_soft_deleted_places_are_dropped_with_overnight_remapped(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    trip, places = await _world(make_actor, db_session)
    places["lisbon"].deleted_at = datetime.now(UTC)
    await db_session.flush()
    snap = await build_snapshot(db_session, trip, "member")
    assert [s.kind for s in snap.days[0].stops] == ["sleep"]
    assert snap.days[0].overnight_stop == 0


async def test_snapshot_leaves_source_rows_untouched(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    await db_session.flush()
    models = [Trip, Place, Stay, Day, Stop, Lodging, ChecklistItem, WishlistItem]

    async def state() -> list[tuple[str, int, datetime]]:
        out = []
        for model in models:
            for row in await db_session.scalars(select(model)):
                out.append((str(row.id), row.version, row.updated_at))
        return sorted(out)

    before = await state()
    await build_snapshot(db_session, trip, "member")
    await build_snapshot(db_session, trip, "public", include_origin=True, include_wishlist=True)
    assert not db_session.dirty
    await db_session.flush()
    assert await state() == before


async def test_snapshot_round_trips_and_rejects_bad_payloads(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, trip, "member")
    assert TripSnapshot.model_validate(snap.model_dump()) == snap
    assert TripSnapshot.model_validate_json(snap.model_dump_json()) == snap
    data = snap.model_dump(mode="json")
    with pytest.raises(ValidationError):
        TripSnapshot.model_validate({**data, "schema_version": 2})
    with pytest.raises(ValidationError):
        TripSnapshot.model_validate({**data, "extra": 1})
    bad = json.loads(json.dumps(data))
    bad["days"][0]["stops"][0]["place"] = "p999"
    with pytest.raises(ValidationError):
        TripSnapshot.model_validate(bad)
    bad = json.loads(json.dumps(data))
    bad["days"][0]["stay"] = 9
    with pytest.raises(ValidationError):
        TripSnapshot.model_validate(bad)
    bad = json.loads(json.dumps(data))
    bad["places"][0]["id"] = "x"
    with pytest.raises(ValidationError):
        TripSnapshot.model_validate(bad)


async def test_summary_lists_days_stays_and_preview_points(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, trip, "member")
    summary = summarize(snap)
    assert summary.day_count == 2 and summary.stay_names == ["Lisbon", "Porto"]
    assert summary.preview_points == [(-9.1, 38.7), (-9.14, 38.71), (-8.6, 41.1)]
    no_stops = snap.model_copy(
        update={
            "days": [d.model_copy(update={"stops": [], "overnight_stop": None}) for d in snap.days]
        }
    )
    assert summarize(no_stops).preview_points == [(-9.1, 38.7), (-8.6, 41.1)]
    many = snap.model_copy(
        update={"days": [snap.days[0].model_copy(update={"stops": snap.days[0].stops * 40})]}
    )
    assert len(summarize(many).preview_points) == 50
