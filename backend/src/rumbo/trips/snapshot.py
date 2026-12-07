"""Build a TripSnapshot (see `snapshot_schemas.py`) from a live trip. Pure read.

Two profiles: 'member' (a trip member saving a template or duplicating: shared notes, shared
packing items, fuel inputs, wishlist) and 'public' (a share link: no notes, no packing, no fuel
inputs; origin and wishlist only when the link opts in, like `copy_trip`). Never in any profile:
stay notes, members, invites, bookings and booking links, expenses, journal, photos, GPX, polls,
absences, private notes, private checklist items, documents, transport status, share links, chat.
Place fields are limited to name, coordinates, country, timezone, category, bbox and external_ref.
"""

import uuid
from typing import Literal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.checklist.models import ChecklistItem
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip
from rumbo.trips.snapshot_schemas import (
    SnapshotDay,
    SnapshotLodging,
    SnapshotPackingItem,
    SnapshotPlace,
    SnapshotStay,
    SnapshotStop,
    SnapshotSummary,
    SnapshotTrip,
    SnapshotWishlistItem,
    TripSnapshot,
)
from rumbo.wishlist.models import WishlistItem

SnapshotProfile = Literal["member", "public"]

PREVIEW_POINTS_MAX = 50


class _Places:
    """Place table by value: one local key per place row, in first-use order."""

    def __init__(self) -> None:
        self.keys: dict[uuid.UUID, str] = {}
        self.rows: list[SnapshotPlace] = []

    def key(self, place: Place) -> str:
        if place.id not in self.keys:
            key = f"p{len(self.rows) + 1}"
            self.keys[place.id] = key
            self.rows.append(
                SnapshotPlace(
                    key=key,
                    name=place.name,
                    longitude=place.location[0],
                    latitude=place.location[1],
                    country_code=place.country_code,
                    timezone=place.timezone,
                    category=place.category,
                    bbox=place.bbox,
                    external_ref=place.external_ref,
                )
            )
        return self.keys[place.id]


async def live_itinerary(
    db: AsyncSession, trip_id: uuid.UUID
) -> list[tuple[Day, list[tuple[Stop, Place]]]]:
    days = list(
        await db.scalars(
            select(Day)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    )
    rows = await db.execute(
        select(Stop, Place)
        .join(Place, Place.id == Stop.place_id)
        .where(Stop.day_id.in_([d.id for d in days]), Stop.deleted_at.is_(None))
        .order_by(Stop.day_id, Stop.position)
    )
    by_day: dict[uuid.UUID, list[tuple[Stop, Place]]] = {d.id: [] for d in days}
    for stop, place in rows.all():
        by_day[stop.day_id].append((stop, place))
    return [(d, by_day[d.id]) for d in days]


async def live_stays(db: AsyncSession, trip_id: uuid.UUID) -> list[tuple[Stay, Place]]:
    """Live stays in order with their places. Notes stay behind."""
    rows = await db.execute(
        select(Stay, Place)
        .join(Place, Place.id == Stay.place_id)
        .where(Stay.trip_id == trip_id, Stay.deleted_at.is_(None), Place.deleted_at.is_(None))
        .order_by(Stay.position)
    )
    return list(rows.all())


async def _live_place(db: AsyncSession, place_id: uuid.UUID | None) -> Place | None:
    if place_id is None:
        return None
    place = await db.get(Place, place_id)
    return place if place is not None and place.deleted_at is None else None


async def build_snapshot(
    db: AsyncSession,
    trip: Trip,
    profile: SnapshotProfile,
    *,
    include_origin: bool = False,
    include_wishlist: bool = False,
) -> TripSnapshot:
    """`include_origin` / `include_wishlist` are the share link's flags and only matter for
    'public'; 'member' always includes origin and wishlist."""
    member = profile == "member"
    places = _Places()

    destination = await _live_place(db, trip.destination_place_id)
    origin = await _live_place(db, trip.origin_place_id) if member or include_origin else None
    destination_key = places.key(destination) if destination is not None else None
    origin_key = places.key(origin) if origin is not None else None

    stay_index: dict[uuid.UUID, int] = {}
    stays: list[SnapshotStay] = []
    for stay, place in await live_stays(db, trip.id):
        stay_index[stay.id] = len(stays)
        stays.append(SnapshotStay(place=places.key(place), nights=stay.nights))

    lodging_key: dict[uuid.UUID, str] = {}
    lodgings: list[SnapshotLodging] = []
    lodging_rows = await db.execute(
        select(Lodging, Place)
        .join(Place, Place.id == Lodging.place_id)
        .where(
            Lodging.trip_id == trip.id,
            Lodging.deleted_at.is_(None),
            Place.deleted_at.is_(None),
        )
        .order_by(Lodging.created_at, Lodging.id)
    )
    for lodging, place in lodging_rows.all():
        key = f"l{len(lodgings) + 1}"
        lodging_key[lodging.id] = key
        lodgings.append(
            SnapshotLodging(
                key=key, place=places.key(place), notes=lodging.notes if member else None
            )
        )

    days: list[SnapshotDay] = []
    for day, stop_rows in await live_itinerary(db, trip.id):
        stops: list[SnapshotStop] = []
        overnight: int | None = None
        for stop, place in stop_rows:
            if place.deleted_at is not None:
                continue
            if stop.id == day.overnight_stop_id:
                overnight = len(stops)
            stops.append(
                SnapshotStop(
                    place=places.key(place),
                    kind=stop.kind,
                    planned_arrival=stop.planned_arrival,
                    planned_departure=stop.planned_departure,
                    duration_minutes=stop.duration_minutes,
                    notes=stop.notes if member else None,
                )
            )
        days.append(
            SnapshotDay(
                title=day.title,
                notes=day.notes if member else None,
                stay=stay_index.get(day.stay_id) if day.stay_id is not None else None,
                lodging=lodging_key.get(day.lodging_id) if day.lodging_id is not None else None,
                overnight_stop=overnight,
                stops=stops,
            )
        )

    packing: list[SnapshotPackingItem] = []
    if member:
        items = await db.scalars(
            select(ChecklistItem)
            .where(
                ChecklistItem.trip_id == trip.id,
                ChecklistItem.deleted_at.is_(None),
                ChecklistItem.private_user_id.is_(None),
            )
            .order_by(ChecklistItem.position)
        )
        packing = [
            SnapshotPackingItem(title=i.title, category=i.category, quantity=i.quantity)
            for i in items
        ]

    wishlist: list[SnapshotWishlistItem] = []
    if member or include_wishlist:
        wishlist_rows = await db.execute(
            select(WishlistItem, Place)
            .join(Place, Place.id == WishlistItem.place_id)
            .where(
                WishlistItem.trip_id == trip.id,
                WishlistItem.deleted_at.is_(None),
                Place.deleted_at.is_(None),
            )
            .order_by(WishlistItem.position)
        )
        wishlist = [
            SnapshotWishlistItem(place=places.key(place), note=item.note, category=item.category)
            for item, place in wishlist_rows.all()
        ]

    return TripSnapshot(
        trip=SnapshotTrip(
            title=trip.title,
            travel_style=trip.travel_style,
            vehicle_profile=trip.vehicle_profile,
            max_drive_minutes_per_day=trip.max_drive_minutes_per_day,
            ev_range_km=trip.ev_range_km,
            vehicle_height_m=trip.vehicle_height_m,
            vehicle_width_m=trip.vehicle_width_m,
            vehicle_length_m=trip.vehicle_length_m,
            vehicle_weight_t=trip.vehicle_weight_t,
            fuel_consumption_per_100=trip.fuel_consumption_per_100 if member else None,
            fuel_price=trip.fuel_price if member else None,
            fuel_price_currency=trip.fuel_price_currency if member else None,
        ),
        places=places.rows,
        destination=destination_key,
        origin=origin_key,
        stays=stays,
        lodgings=lodgings,
        days=days,
        packing=packing,
        wishlist=wishlist,
    )


def summarize(snapshot: TripSnapshot) -> SnapshotSummary:
    """For the template list: day count, stay names in order and up to 50 preview coordinates
    (the stops' places in order, else the stays')."""
    by_key = {p.key: p for p in snapshot.places}
    stay_places = [by_key[s.place] for s in snapshot.stays]
    stop_places = [by_key[stop.place] for day in snapshot.days for stop in day.stops]
    points = stop_places or stay_places
    return SnapshotSummary(
        day_count=len(snapshot.days),
        stay_names=[p.name for p in stay_places],
        preview_points=[(p.longitude, p.latitude) for p in points[:PREVIEW_POINTS_MAX]],
    )
