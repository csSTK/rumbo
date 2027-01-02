"""Create a new trip from a TripSnapshot (share-link copy, duplicate; later templates).

The trip, its owner membership, places, stays, lodgings, days, stops, packing items and wishlist
are written in ONE transaction through the itinerary and checklist services with `commit=False`;
legs are routed after the commit (`compute_clone_legs`, derived data, failure only logged).
Source rows are never touched: the snapshot holds no ids.

Places: a ref with `external_ref` reuses the live cache row, is inserted as a cache row when none
exists and becomes a private clone when only a soft-deleted row holds the ref; a user-created
place becomes a new private row (one per snapshot place key).
"""

import logging
import uuid
from datetime import date, timedelta
from typing import cast

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.checklist import service as checklist_service
from rumbo.checklist.schemas import ChecklistItemCreate
from rumbo.common.text import clean_text
from rumbo.integrations.fx import RateSource
from rumbo.integrations.routing import Router
from rumbo.trips import itinerary_service, legs
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import DayCreate, DayUpdate, StopCreate, StopKind
from rumbo.trips.models import Lodging, Place, Stay, Trip, TripMember
from rumbo.trips.schemas import TripOut
from rumbo.trips.service import _apply_fuel, _out
from rumbo.trips.snapshot import build_snapshot
from rumbo.trips.snapshot_schemas import SnapshotPlace, TripSnapshot
from rumbo.wishlist.models import WishlistItem

logger = logging.getLogger(__name__)


def _new_place(sp: SnapshotPlace, *, external_ref: str | None) -> Place:
    place = Place(
        name=clean_text(sp.name) or sp.name,
        location=(sp.longitude, sp.latitude),
        country_code=sp.country_code,
        timezone=sp.timezone,
        category=clean_text(sp.category) or None if sp.category else None,
        external_ref=external_ref,
    )
    place.bbox = sp.bbox
    return place


async def _resolve_place(db: AsyncSession, sp: SnapshotPlace) -> uuid.UUID:
    ref = sp.external_ref
    if ref is not None:
        existing = await db.scalar(select(Place).where(Place.external_ref == ref))
        if existing is None:
            cache = _new_place(sp, external_ref=ref)
            try:
                async with db.begin_nested():  # a concurrent insert of the ref must not abort us
                    db.add(cache)
                    await db.flush()
                return cache.id
            except IntegrityError:
                if cache in db:  # the savepoint rollback normally expunged it already
                    db.expunge(cache)
                existing = await db.scalar(select(Place).where(Place.external_ref == ref))
        if existing is not None and existing.deleted_at is None:
            return existing.id
        # Only a soft-deleted row holds the ref (unique): keep the data as a private place.
    clone = _new_place(sp, external_ref=None)
    db.add(clone)
    await db.flush()
    return clone.id


async def create_trip_from_snapshot(
    db: AsyncSession,
    user: User,
    snapshot: TripSnapshot,
    title: str,
    start_date: date | None,
    *,
    span: timedelta | None = None,
    rates: RateSource | None = None,
) -> tuple[Trip, list[legs.Pair]]:
    """The new trip owned by `user` and the leg pairs to route after the commit. Dates: with
    `start_date` the end is start + `span` (default: one day less than the snapshot's days);
    without, the trip and its days are undated."""
    info = snapshot.trip
    if span is None:
        span = timedelta(days=max(len(snapshot.days) - 1, 0))
    trip = Trip(
        title=title,
        start_date=start_date,
        end_date=start_date + span if start_date is not None else None,
        travel_style=info.travel_style,
        vehicle_profile=info.vehicle_profile,
        max_drive_minutes_per_day=info.max_drive_minutes_per_day,
        vehicle_height_m=info.vehicle_height_m,
        vehicle_width_m=info.vehicle_width_m,
        vehicle_length_m=info.vehicle_length_m,
        vehicle_weight_t=info.vehicle_weight_t,
        ev_range_km=info.ev_range_km,
        currency=user.home_currency,
    )
    try:
        place_ids = {sp.key: await _resolve_place(db, sp) for sp in snapshot.places}
        if snapshot.destination is not None:
            trip.destination_place_id = place_ids[snapshot.destination]
        if snapshot.origin is not None:
            trip.origin_place_id = place_ids[snapshot.origin]
        # Fuel inputs only for a road trip with a vehicle; the trip-currency price is recomputed.
        fuel: dict[str, object] = {
            "fuel_consumption_per_100": info.fuel_consumption_per_100,
            "fuel_price": info.fuel_price,
            "fuel_price_currency": info.fuel_price_currency,
        }
        if (
            trip.travel_style == "road_trip"
            and trip.vehicle_profile is not None
            and any(v is not None for v in fuel.values())
        ):
            await _apply_fuel(db, trip, fuel, rates)
            for field, value in fuel.items():
                setattr(trip, field, value)
        db.add(trip)
        await db.flush()
        db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
        await db.flush()
        access = TripAccess(trip=trip, user=user, role="owner")

        stay_ids: list[uuid.UUID] = []
        for position, snap_stay in enumerate(snapshot.stays):
            stay = Stay(
                trip_id=trip.id,
                place_id=place_ids[snap_stay.place],
                position=position,
                nights=snap_stay.nights,
            )
            db.add(stay)
            await db.flush()
            stay_ids.append(stay.id)
        snap_lodgings = {lodging.key: lodging for lodging in snapshot.lodgings}
        lodging_ids: dict[str, uuid.UUID] = {}  # the row of the current run of each lodging
        previous_lodging: str | None = None
        for snap_day in snapshot.days:
            day = await itinerary_service.create_day(
                db,
                access,
                None,
                DayCreate(
                    title=snap_day.title,
                    notes=snap_day.notes,
                    stay_id=stay_ids[snap_day.stay] if snap_day.stay is not None else None,
                ),
                commit=False,
            )
            stop_ids: list[uuid.UUID] = []
            for snap_stop in snap_day.stops:
                created = await itinerary_service.create_stop(
                    db,
                    access,
                    None,
                    day.id,
                    StopCreate(
                        place_id=place_ids[snap_stop.place],
                        kind=cast(StopKind, snap_stop.kind),
                        planned_arrival=snap_stop.planned_arrival,
                        planned_departure=snap_stop.planned_departure,
                        duration_minutes=snap_stop.duration_minutes,
                        notes=snap_stop.notes,
                    ),
                    commit=False,
                )
                stop_ids.append(created.id)
            if snap_day.lodging is not None:
                if snap_day.lodging != previous_lodging:
                    # A lodging whose days have a gap becomes one row per run: each run is
                    # consecutive, and the day check only tolerates splits that already exist.
                    snap_lodging = snap_lodgings[snap_day.lodging]
                    lodging = Lodging(
                        trip_id=trip.id,
                        place_id=place_ids[snap_lodging.place],
                        notes=snap_lodging.notes,
                    )
                    db.add(lodging)
                    await db.flush()
                    lodging_ids[snap_day.lodging] = lodging.id
                await itinerary_service.update_day(
                    db,
                    access,
                    None,
                    day.id,
                    DayUpdate(lodging_id=lodging_ids[snap_day.lodging]),
                    commit=False,
                )
            previous_lodging = snap_day.lodging
            if snap_day.overnight_stop is not None:
                await itinerary_service.update_day(
                    db,
                    access,
                    None,
                    day.id,
                    DayUpdate(overnight_stop_id=stop_ids[snap_day.overnight_stop]),
                    commit=False,
                )
        for item in snapshot.packing:  # shared, unchecked, unassigned, appended in order
            await checklist_service.create_item(
                db,
                access,
                ChecklistItemCreate(
                    title=item.title, category=item.category, quantity=item.quantity
                ),
                commit=False,
            )
        for position, wish in enumerate(snapshot.wishlist):
            db.add(
                WishlistItem(
                    trip_id=trip.id,
                    place_id=place_ids[wish.place],
                    note=wish.note,
                    category=wish.category,
                    added_by_user_id=user.id,  # never the source author
                    position=position,
                )
            )
        await db.flush()
        pairs = await legs.consecutive_pairs(db, trip.id)
        pairs += await legs.origin_pairs(db, trip)
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    return trip, pairs


async def compute_clone_legs(
    db: AsyncSession, trip: Trip, routing: Router, pairs: list[legs.Pair]
) -> None:
    try:
        await legs.compute(db, trip, routing, pairs)
    except Exception as exc:  # derived data; the clone is already saved
        logger.warning("Leg routing after trip clone failed: %s", type(exc).__name__)


async def duplicate_trip(
    db: AsyncSession,
    access: TripAccess,
    routing: Router,
    title: str | None,
    start_date: date | None,
    rates: RateSource | None = None,
) -> TripOut:
    """A new trip owned by the caller from the 'member' snapshot of the source (any member role).
    With `start_date` the copy spans the day count (end = start + days - 1); without, it is
    undated. Legs are routed after the commit."""
    source = access.trip
    snapshot = await build_snapshot(db, source, "member")
    trip, pairs = await create_trip_from_snapshot(
        db, access.user, snapshot, title or source.title, start_date, rates=rates
    )
    await compute_clone_legs(db, trip, routing, pairs)
    return await _out(db, trip, "owner")
