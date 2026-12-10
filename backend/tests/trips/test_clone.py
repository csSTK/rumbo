"""The clone service: a TripSnapshot becomes a new trip owned by the caller, in one transaction."""

import uuid
from datetime import UTC, date, datetime, time
from decimal import Decimal

import pytest
from sqlalchemy import func, select

from rumbo.auth.models import User
from rumbo.budget.models import FxRate
from rumbo.checklist.models import ChecklistItem
from rumbo.trips import itinerary_service
from rumbo.trips.clone import create_trip_from_snapshot
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip, TripMember
from rumbo.trips.snapshot import build_snapshot
from rumbo.trips.snapshot_schemas import TripSnapshot
from rumbo.wishlist.models import WishlistItem
from tests.helpers.budget import OfflineSource
from tests.helpers.trips import _trip


def _place(name: str, lon: float = -9.1, lat: float = 38.7, **kw) -> Place:  # type: ignore[no-untyped-def]
    return Place(
        name=name,
        location=(lon, lat),
        country_code="PT",
        timezone="Europe/Lisbon",
        address="ADDRESS-marker",
        **kw,
    )


async def _uid(actor) -> uuid.UUID:  # type: ignore[no-untyped-def]
    return uuid.UUID((await actor.get("/api/auth/me")).json()["id"])


async def _world(make_actor, db, **trip):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    member = await make_actor("member@example.com")
    t = uuid.UUID(
        await _trip(
            owner,
            start_date="2027-05-01",
            end_date="2027-05-03",
            vehicle_profile="camper",
            **trip,
        )
    )
    oid, mid = await _uid(owner), await _uid(member)
    db.add(TripMember(trip_id=t, user_id=mid, role="editor"))
    source = await db.get(Trip, t)
    source.vehicle_height_m = Decimal("3.10")
    source.vehicle_weight_t = Decimal("3.5")
    source.fuel_consumption_per_100 = Decimal("8.50")
    source.fuel_price = Decimal("1.7500")
    source.fuel_price_currency = "USD"
    source.fuel_price_trip = Decimal("99")  # server-owned, must be recomputed
    lisbon = _place("Lisbon")
    lisbon.bbox = (-9.3, 38.6, -9.0, 38.8)
    porto = _place("Porto", -8.6, 41.1, external_ref="osm:node:77", category="city")
    hotel = _place("Hotel Sol", -9.14, 38.71)
    home = _place("Home", 8.5, 47.3)
    spot = _place("Spot", -9.2, 38.9)
    db.add_all([lisbon, porto, hotel, home, spot])
    await db.flush()
    source.destination_place_id = lisbon.id
    source.origin_place_id = home.id
    s1 = Stay(trip_id=t, place_id=lisbon.id, position=0, nights=1, notes="STAYNOTE-secret")
    s2 = Stay(trip_id=t, place_id=porto.id, position=1, nights=2)
    lodging = Lodging(trip_id=t, place_id=hotel.id, notes="doorcode-4711")
    db.add_all([s1, s2, lodging])
    await db.flush()
    d1 = Day(trip_id=t, position=0, title="Arrive", notes="day note one", stay_id=s1.id)
    d2 = Day(trip_id=t, position=1, title="Go north", stay_id=s2.id)
    db.add_all([d1, d2])
    await db.flush()
    d1.lodging_id = lodging.id
    a = Stop(day_id=d1.id, position=0, place_id=lisbon.id, kind="sight", notes="stop note a")
    b = Stop(
        day_id=d1.id,
        position=1,
        place_id=hotel.id,
        kind="sleep",
        planned_arrival=time(18, 0),
        planned_departure=time(19, 0),
        duration_minutes=60,
    )
    c = Stop(day_id=d2.id, position=0, place_id=porto.id, kind="food")
    db.add_all([a, b, c])
    await db.flush()
    d1.overnight_stop_id = b.id
    # Shared and private items of both members, positions interleaved by creation.
    db.add_all(
        [
            ChecklistItem(trip_id=t, title="Tent", category="camping", quantity=2, position=0),
            ChecklistItem(
                trip_id=t,
                title="PRIV-owner",
                position=0,
                private_user_id=oid,
                assignee_user_id=oid,
            ),
            ChecklistItem(
                trip_id=t,
                title="Passport",
                category="documents",
                position=1,
                assignee_user_id=oid,
                checked_at=datetime.now(UTC),
                checked_by_user_id=oid,
            ),
            ChecklistItem(
                trip_id=t,
                title="PRIV-member",
                position=0,
                private_user_id=mid,
                assignee_user_id=mid,
            ),
            ChecklistItem(trip_id=t, title="Stove", position=2),
        ]
    )
    db.add_all(
        [
            WishlistItem(
                trip_id=t, place_id=porto.id, position=0, note="try port", category="food"
            ),
            WishlistItem(trip_id=t, place_id=spot.id, position=1, added_by_user_id=oid),
        ]
    )
    await db.commit()
    caller = make_caller = await make_actor("caller@example.com")
    caller_user = await db.get(User, await _uid(make_caller))
    assert caller is not None and caller_user is not None
    return source, caller_user, {"lisbon": lisbon, "porto": porto, "hotel": hotel, "home": home}


async def _clone(db, user, snapshot, start=date(2028, 1, 10), **kw):  # type: ignore[no-untyped-def]
    trip, _pairs = await create_trip_from_snapshot(
        db, user, snapshot, snapshot.trip.title, start, rates=OfflineSource(), **kw
    )
    return trip


async def _days_with_stops(db, trip_id):  # type: ignore[no-untyped-def]
    days = list(
        await db.scalars(
            select(Day)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    )
    out = []
    for d in days:
        stops = list(
            await db.scalars(
                select(Stop)
                .where(Stop.day_id == d.id, Stop.deleted_at.is_(None))
                .order_by(Stop.position)
            )
        )
        out.append((d, stops))
    return out


async def test_member_snapshot_clone_equals_the_source_itinerary(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    trip = await _clone(db_session, caller, snap)
    assert trip.id != source.id and trip.title == "Portugal"
    assert trip.travel_style == "road_trip" and trip.vehicle_profile == "camper"
    members = list(
        await db_session.scalars(select(TripMember).where(TripMember.trip_id == trip.id))
    )
    assert [(m.user_id, m.role) for m in members] == [(caller.id, "owner")]
    stays = list(
        await db_session.scalars(
            select(Stay).where(Stay.trip_id == trip.id).order_by(Stay.position)
        )
    )
    assert [(s.nights, s.position, s.notes) for s in stays] == [(1, 0, None), (2, 1, None)]
    lodgings = list(await db_session.scalars(select(Lodging).where(Lodging.trip_id == trip.id)))
    assert [(lo.notes, lo.booking_id) for lo in lodgings] == [("doorcode-4711", None)]
    days = await _days_with_stops(db_session, trip.id)
    (d1, s1), (d2, s2) = days
    assert [(d.title, d.notes) for d, _ in days] == [("Arrive", "day note one"), ("Go north", None)]
    assert d1.stay_id == stays[0].id and d2.stay_id == stays[1].id
    assert d1.lodging_id == lodgings[0].id and d2.lodging_id is None
    assert [s.kind for s in s1] == ["sight", "sleep"] and s1[0].notes == "stop note a"
    assert d1.overnight_stop_id == s1[1].id and d2.overnight_stop_id is None
    assert (s1[1].planned_arrival, s1[1].planned_departure, s1[1].duration_minutes) == (
        time(18, 0),
        time(19, 0),
        60,
    )
    assert [s.kind for s in s2] == ["food"]
    dest = await db_session.get(Place, trip.destination_place_id)
    origin = await db_session.get(Place, trip.origin_place_id)
    assert dest is not None and dest.name == "Lisbon" and dest.bbox == (-9.3, 38.6, -9.0, 38.8)
    assert origin is not None and origin.name == "Home"


async def test_packing_has_only_shared_items_unchecked_in_source_order(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    trip = await _clone(db_session, caller, snap)
    items = list(
        await db_session.scalars(
            select(ChecklistItem)
            .where(ChecklistItem.trip_id == trip.id)
            .order_by(ChecklistItem.position)
        )
    )
    assert [(i.title, i.position) for i in items] == [("Tent", 0), ("Passport", 1), ("Stove", 2)]
    assert [(i.category, i.quantity) for i in items] == [
        ("camping", 2),
        ("documents", None),
        (None, None),
    ]
    for i in items:
        assert i.private_user_id is None and i.assignee_user_id is None
        assert i.checked_at is None and i.checked_by_user_id is None


async def test_public_snapshot_clone_has_no_notes_and_no_packing(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "public")
    trip = await _clone(db_session, caller, snap)
    days = await _days_with_stops(db_session, trip.id)
    assert all(d.notes is None for d, _ in days)
    assert all(s.notes is None for _, stops in days for s in stops)
    lodgings = list(await db_session.scalars(select(Lodging).where(Lodging.trip_id == trip.id)))
    assert [lo.notes for lo in lodgings] == [None]
    stays = list(await db_session.scalars(select(Stay).where(Stay.trip_id == trip.id)))
    assert all(s.notes is None for s in stays)
    assert (
        await db_session.scalar(
            select(func.count()).select_from(ChecklistItem).where(ChecklistItem.trip_id == trip.id)
        )
        == 0
    )
    assert trip.origin_place_id is None
    assert (
        await db_session.scalar(
            select(func.count()).select_from(WishlistItem).where(WishlistItem.trip_id == trip.id)
        )
        == 0
    )


async def _state(db, trip_id):  # type: ignore[no-untyped-def]
    out = {}
    for model in (Trip, Stay, Day, Stop, Lodging, Place, ChecklistItem):
        rows = await db.execute(select(model.id, model.version, model.updated_at))
        out[model] = sorted((tuple(r) for r in rows.all()), key=str)
    return out


async def test_clone_leaves_source_rows_untouched(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    source_id = source.id
    db_session.expire_all()
    await db_session.refresh(caller)
    before = await _state(db_session, source_id)
    trip = await _clone(db_session, caller, snap)
    new_id = trip.id
    db_session.expire_all()
    after = await _state(db_session, source_id)
    for model, rows in before.items():
        kept = [r for r in after[model] if r in rows]
        assert kept == rows, model
    assert new_id != source_id


async def test_cache_place_is_reused_by_external_ref(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, places = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    trip = await _clone(db_session, caller, snap)
    stay = list(
        await db_session.scalars(
            select(Stay).where(Stay.trip_id == trip.id).order_by(Stay.position)
        )
    )[1]
    assert stay.place_id == places["porto"].id


async def test_missing_cache_place_is_inserted_as_cache_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, places = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    await db_session.execute(Stop.__table__.delete().where(Stop.place_id == places["porto"].id))
    await db_session.execute(Stay.__table__.delete().where(Stay.place_id == places["porto"].id))
    await db_session.execute(
        WishlistItem.__table__.delete().where(WishlistItem.place_id == places["porto"].id)
    )
    await db_session.execute(Place.__table__.delete().where(Place.id == places["porto"].id))
    await db_session.commit()
    trip = await _clone(db_session, caller, snap)
    row = await db_session.scalar(select(Place).where(Place.external_ref == "osm:node:77"))
    assert row is not None and row.deleted_at is None and row.name == "Porto"
    assert row.address is None
    stay = list(
        await db_session.scalars(
            select(Stay).where(Stay.trip_id == trip.id).order_by(Stay.position)
        )
    )[1]
    assert stay.place_id == row.id


async def test_soft_deleted_cache_place_becomes_a_private_clone(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, places = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    places["porto"].deleted_at = datetime.now(UTC)
    await db_session.commit()
    trip = await _clone(db_session, caller, snap)
    stay = list(
        await db_session.scalars(
            select(Stay).where(Stay.trip_id == trip.id).order_by(Stay.position)
        )
    )[1]
    assert stay.place_id != places["porto"].id
    clone = await db_session.get(Place, stay.place_id)
    assert clone is not None and clone.external_ref is None and clone.deleted_at is None
    assert clone.name == "Porto" and clone.category == "city"


async def test_private_places_are_cloned_once_per_key_and_not_shared(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    source, caller, places = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    trip = await _clone(db_session, caller, snap)
    source_ids = {p.id for p in places.values()}
    days = await _days_with_stops(db_session, trip.id)
    first_stop = days[0][1][0]
    assert trip.destination_place_id == first_stop.place_id  # one clone for destination and stop
    assert trip.destination_place_id not in source_ids
    assert trip.origin_place_id not in source_ids
    lodging = await db_session.scalar(select(Lodging).where(Lodging.trip_id == trip.id))
    assert lodging is not None and lodging.place_id == days[0][1][1].place_id
    assert lodging.place_id not in source_ids
    n_hotel = await db_session.scalar(
        select(func.count()).select_from(Place).where(Place.name == "Hotel Sol")
    )
    assert n_hotel == 2  # the source's and one clone shared by lodging and stop


async def test_dates_follow_the_start_date_or_stay_empty(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    dated = await _clone(db_session, caller, snap, date(2028, 1, 10))
    assert (dated.start_date, dated.end_date) == (date(2028, 1, 10), date(2028, 1, 11))
    spanned = await _clone(
        db_session, caller, snap, date(2028, 1, 10), span=date(2027, 5, 3) - date(2027, 5, 1)
    )
    assert spanned.end_date == date(2028, 1, 12)
    undated = await _clone(db_session, caller, snap, None)
    assert undated.start_date is None and undated.end_date is None
    assert len(await _days_with_stops(db_session, undated.id)) == 2


async def test_failure_mid_clone_leaves_nothing_behind(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    counts = {}
    for model in (Trip, TripMember, Place, ChecklistItem, Stop):
        counts[model] = await db_session.scalar(select(func.count()).select_from(model))
    original = itinerary_service.create_stop
    calls = 0

    async def flaky(*args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("boom")
        return await original(*args, **kwargs)

    monkeypatch.setattr(itinerary_service, "create_stop", flaky)
    with pytest.raises(RuntimeError):
        await _clone(db_session, caller, snap)
    db_session.expire_all()
    for model, n in counts.items():
        assert await db_session.scalar(select(func.count()).select_from(model)) == n, model


async def test_member_clone_carries_camper_dims_fuel_and_wishlist(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    db_session.add(FxRate(rate_date=date.today(), currency="USD", rate=Decimal("1.25")))
    source, caller, _ = await _world(make_actor, db_session)
    await db_session.commit()
    snap = await build_snapshot(db_session, source, "member")
    trip = await _clone(db_session, caller, snap)
    assert trip.vehicle_height_m == Decimal("3.10") and trip.vehicle_weight_t == Decimal("3.5")
    assert trip.fuel_consumption_per_100 == Decimal("8.50")
    assert trip.fuel_price == Decimal("1.7500") and trip.fuel_price_currency == "USD"
    assert trip.currency == caller.home_currency == "EUR"
    assert trip.fuel_price_trip == Decimal("1.400000")  # 1.75 USD / 1.25, not the source's 99
    assert trip.fuel_price_rate_date == date.today()
    items = list(
        await db_session.scalars(
            select(WishlistItem)
            .where(WishlistItem.trip_id == trip.id)
            .order_by(WishlistItem.position)
        )
    )
    assert [(i.position, i.note, i.category) for i in items] == [
        (0, "try port", "food"),
        (1, None, None),
    ]
    assert {i.added_by_user_id for i in items} == {caller.id}


async def test_fuel_price_without_a_rate_is_null(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    trip = await _clone(db_session, caller, snap)
    assert trip.fuel_price == Decimal("1.7500")
    assert trip.fuel_price_trip is None and trip.fuel_price_rate_date is None


async def test_public_clone_has_camper_dims_and_no_fuel(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "public")
    trip = await _clone(db_session, caller, snap)
    assert trip.vehicle_height_m == Decimal("3.10") and trip.vehicle_weight_t == Decimal("3.5")
    assert trip.fuel_consumption_per_100 is None and trip.fuel_price is None
    assert trip.fuel_price_currency is None and trip.fuel_price_trip is None


async def test_fuel_is_dropped_for_a_trip_without_a_vehicle(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    source, caller, _ = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    data = snap.model_dump(mode="json")
    data["trip"]["vehicle_profile"] = None
    trip = await _clone(db_session, caller, TripSnapshot.model_validate(data))
    assert trip.fuel_price is None and trip.fuel_consumption_per_100 is None


async def test_concurrent_cache_insert_reuses_the_winning_row(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    source, caller, places = await _world(make_actor, db_session)
    snap = await build_snapshot(db_session, source, "member")
    original = db_session.scalar
    missed = False

    async def lookup_misses_once(statement, *args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal missed
        if not missed and "external_ref" in str(statement):
            missed = True  # the row exists, but another request's insert was not visible yet
            return None
        return await original(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "scalar", lookup_misses_once)
    trip = await _clone(db_session, caller, snap)
    monkeypatch.undo()
    assert missed
    rows = list(await db_session.scalars(select(Place).where(Place.external_ref == "osm:node:77")))
    assert [r.id for r in rows] == [places["porto"].id]
    stay = list(
        await db_session.scalars(
            select(Stay).where(Stay.trip_id == trip.id).order_by(Stay.position)
        )
    )[1]
    assert stay.place_id == places["porto"].id
