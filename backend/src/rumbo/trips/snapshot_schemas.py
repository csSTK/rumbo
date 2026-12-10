"""TripSnapshot v1: a self-contained, id-free copy of a trip's plan.

Local keys (`p1`, `l1`, ...) and list indexes are snapshot-internal; the payload holds no source
ids, user ids, positions or timestamps. Unknown keys and any other `schema_version` are rejected.
"""

from datetime import time
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SnapshotPlace(_Strict):
    key: str
    name: str
    longitude: float
    latitude: float
    country_code: str
    timezone: str
    category: str | None = None
    bbox: tuple[float, float, float, float] | None = None
    external_ref: str | None = None


class SnapshotTrip(_Strict):
    title: str
    travel_style: str
    vehicle_profile: str | None = None
    max_drive_minutes_per_day: int | None = None
    ev_range_km: int | None = None
    vehicle_height_m: Decimal | None = None
    vehicle_width_m: Decimal | None = None
    vehicle_length_m: Decimal | None = None
    vehicle_weight_t: Decimal | None = None
    # Member profile only.
    fuel_consumption_per_100: Decimal | None = None
    fuel_price: Decimal | None = None
    fuel_price_currency: str | None = None


class SnapshotStay(_Strict):
    place: str
    nights: int


class SnapshotLodging(_Strict):
    key: str
    place: str
    notes: str | None = None


class SnapshotStop(_Strict):
    place: str
    kind: str
    planned_arrival: time | None = None
    planned_departure: time | None = None
    duration_minutes: int | None = None
    notes: str | None = None


class SnapshotDay(_Strict):
    title: str | None = None
    notes: str | None = None
    stay: int | None = None  # index into `stays`
    lodging: str | None = None  # lodging key
    overnight_stop: int | None = None  # index into this day's `stops`
    stops: list[SnapshotStop] = Field(default_factory=list)


class SnapshotPackingItem(_Strict):
    title: str
    category: str | None = None
    quantity: int | None = None


class SnapshotWishlistItem(_Strict):
    place: str
    note: str | None = None
    category: str | None = None


class TripSnapshot(_Strict):
    schema_version: Literal[1] = 1
    trip: SnapshotTrip
    places: list[SnapshotPlace] = Field(default_factory=list)
    destination: str | None = None  # place key
    origin: str | None = None  # place key
    stays: list[SnapshotStay] = Field(default_factory=list)
    lodgings: list[SnapshotLodging] = Field(default_factory=list)
    days: list[SnapshotDay] = Field(default_factory=list)
    packing: list[SnapshotPackingItem] = Field(default_factory=list)
    wishlist: list[SnapshotWishlistItem] = Field(default_factory=list)

    @model_validator(mode="after")
    def _references_resolve(self) -> TripSnapshot:
        place_keys = {p.key for p in self.places}
        lodging_keys = {lodging.key for lodging in self.lodgings}
        if len(place_keys) != len(self.places) or len(lodging_keys) != len(self.lodgings):
            raise ValueError("duplicate key")
        refs = [self.destination, self.origin]
        refs += [s.place for s in self.stays] + [lodging.place for lodging in self.lodgings]
        refs += [w.place for w in self.wishlist]
        for day in self.days:
            refs += [stop.place for stop in day.stops]
            if day.stay is not None and not 0 <= day.stay < len(self.stays):
                raise ValueError("stay index out of range")
            if day.lodging is not None and day.lodging not in lodging_keys:
                raise ValueError("unknown lodging key")
            if day.overnight_stop is not None and not 0 <= day.overnight_stop < len(day.stops):
                raise ValueError("overnight stop index out of range")
        if any(ref is not None and ref not in place_keys for ref in refs):
            raise ValueError("unknown place key")
        return self


class SnapshotSummary(_Strict):
    day_count: int
    stay_names: list[str]
    # (longitude, latitude), at most 50: the stops' places, else the stays'.
    preview_points: list[tuple[float, float]]
