import uuid
from datetime import date, datetime, time
from decimal import Decimal
from typing import Any, cast

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Numeric,
    String,
    Text,
    Time,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.types import UserDefinedType

from rumbo.common.db import Base, IdTimestampMixin, SyncMixin

TRAVEL_STYLES = ("road_trip", "backpacking", "city_trip")
VEHICLE_PROFILES = ("car", "camper", "ev", "motorbike")
MEMBER_ROLES = ("owner", "editor", "viewer")
INVITE_STATUSES = ("pending", "accepted", "declined", "revoked")
STOP_KINDS = ("sight", "food", "sleep", "fuel", "charging", "transport", "other")
STOP_SOURCES = ("manual", "ai", "import")
LEG_MODES = ("drive", "walk", "transit", "ferry", "flight")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class GeographyPoint(UserDefinedType[tuple[float, float]]):
    """PostGIS `geography(Point, 4326)`; Python side is a `(longitude, latitude)` tuple."""

    cache_ok = True

    def get_col_spec(self, **kw: Any) -> str:
        return "geography(Point, 4326)"

    def bind_processor(self, dialect: Any) -> Any:
        def process(value: tuple[float, float] | None) -> str | None:
            if value is None:
                return None
            lon, lat = value
            return f"SRID=4326;POINT({float(lon)!r} {float(lat)!r})"

        return process

    def bind_expression(self, bindvalue: Any) -> ColumnElement[Any]:
        return func.ST_GeogFromText(bindvalue, type_=self)

    def column_expression(self, col: Any) -> ColumnElement[Any]:
        return func.ST_AsText(col, type_=self)

    def result_processor(self, dialect: Any, coltype: Any) -> Any:
        def process(value: str | None) -> tuple[float, float] | None:
            if value is None:
                return None
            lon, lat = value.removeprefix("POINT(").removesuffix(")").split()
            return float(lon), float(lat)

        return process


@compiles(GeographyPoint)
def _compile_geography(type_: GeographyPoint, compiler: Any, **kw: Any) -> str:
    return type_.get_col_spec()


class GeographyLineString(UserDefinedType[list[tuple[float, float]]]):
    """PostGIS `geography(LineString, 4326)`; Python side is a list of `(longitude, latitude)`."""

    cache_ok = True

    def get_col_spec(self, **kw: Any) -> str:
        return "geography(LineString, 4326)"

    def bind_processor(self, dialect: Any) -> Any:
        def process(value: list[tuple[float, float]] | None) -> str | None:
            if value is None:
                return None
            coords = ", ".join(f"{float(lon)!r} {float(lat)!r}" for lon, lat in value)
            return f"SRID=4326;LINESTRING({coords})"

        return process

    def bind_expression(self, bindvalue: Any) -> ColumnElement[Any]:
        return func.ST_GeogFromText(bindvalue, type_=self)

    def column_expression(self, col: Any) -> ColumnElement[Any]:
        return func.ST_AsText(col, type_=self)

    def result_processor(self, dialect: Any, coltype: Any) -> Any:
        def process(value: str | None) -> list[tuple[float, float]] | None:
            if value is None:
                return None
            body = value.removeprefix("LINESTRING(").removesuffix(")")
            return [(float(p.split()[0]), float(p.split()[1])) for p in body.split(",")]

        return process


@compiles(GeographyLineString)
def _compile_geography_line(type_: GeographyLineString, compiler: Any, **kw: Any) -> str:
    return type_.get_col_spec()


class Trip(SyncMixin, Base):
    __tablename__ = "trips"
    __table_args__ = (
        CheckConstraint(_in("travel_style", TRAVEL_STYLES), name="travel_style"),
        CheckConstraint(
            "vehicle_profile IS NULL OR " + _in("vehicle_profile", VEHICLE_PROFILES),
            name="vehicle_profile",
        ),
        CheckConstraint(
            "max_drive_minutes_per_day IS NULL OR max_drive_minutes_per_day > 0",
            name="max_drive_minutes_per_day",
        ),
        CheckConstraint("ev_range_km IS NULL OR ev_range_km >= 0", name="ev_range_km"),
        CheckConstraint(
            "daily_budget_minor IS NULL OR daily_budget_minor >= 0", name="daily_budget_minor"
        ),
        CheckConstraint(
            "vehicle_height_m IS NULL OR vehicle_height_m BETWEEN 1.5 AND 4.5",
            name="vehicle_height_m",
        ),
        CheckConstraint(
            "vehicle_width_m IS NULL OR vehicle_width_m BETWEEN 1.5 AND 3.0",
            name="vehicle_width_m",
        ),
        CheckConstraint(
            "vehicle_length_m IS NULL OR vehicle_length_m BETWEEN 2.5 AND 20.0",
            name="vehicle_length_m",
        ),
        CheckConstraint(
            "vehicle_weight_t IS NULL OR vehicle_weight_t BETWEEN 0.5 AND 40.0",
            name="vehicle_weight_t",
        ),
        CheckConstraint(
            "fuel_consumption_per_100 IS NULL OR "
            "(fuel_consumption_per_100 > 0 AND fuel_consumption_per_100 <= 100)",
            name="fuel_consumption_per_100",
        ),
        CheckConstraint("fuel_price IS NULL OR fuel_price > 0", name="fuel_price"),
        CheckConstraint(
            "(fuel_price IS NULL) = (fuel_price_currency IS NULL)",
            name="fuel_price_currency_pair",
        ),
    )

    title: Mapped[str] = mapped_column(String(200))
    start_date: Mapped[date | None] = mapped_column(Date, default=None)
    end_date: Mapped[date | None] = mapped_column(Date, default=None)
    travel_style: Mapped[str] = mapped_column(String(20))
    vehicle_profile: Mapped[str | None] = mapped_column(String(20), default=None)
    max_drive_minutes_per_day: Mapped[int | None] = mapped_column(default=None)
    ev_range_km: Mapped[int | None] = mapped_column(default=None)
    daily_budget_minor: Mapped[int | None] = mapped_column(default=None)
    daily_budget_currency: Mapped[str | None] = mapped_column(String(3), default=None)
    # Camper dimensions for routing (metres, tonnes); NULL means unknown, not zero.
    vehicle_height_m: Mapped[Decimal | None] = mapped_column(Numeric(4, 2), default=None)
    vehicle_width_m: Mapped[Decimal | None] = mapped_column(Numeric(4, 2), default=None)
    vehicle_length_m: Mapped[Decimal | None] = mapped_column(Numeric(4, 2), default=None)
    vehicle_weight_t: Mapped[Decimal | None] = mapped_column(Numeric(4, 1), default=None)
    # Road-trip fuel estimate settings (all optional). The price and its currency are set together.
    # `fuel_price_trip` and `fuel_price_rate_date` are server-owned: the price converted into the
    # trip currency at the ECB rate of that date.
    fuel_consumption_per_100: Mapped[Decimal | None] = mapped_column(Numeric(6, 2), default=None)
    fuel_price: Mapped[Decimal | None] = mapped_column(Numeric(10, 4), default=None)
    fuel_price_currency: Mapped[str | None] = mapped_column(String(3), default=None)
    fuel_price_trip: Mapped[Decimal | None] = mapped_column(Numeric(14, 6), default=None)
    fuel_price_rate_date: Mapped[date | None] = mapped_column(Date, default=None)
    # The currency expenses, shares, balances and settlements are held in. Set at creation (the
    # owner's home currency); locked once the trip has expenses or settlements.
    currency: Mapped[str] = mapped_column(String(3), default="EUR", server_default="EUR")
    cover_image_url: Mapped[str | None] = mapped_column(Text, default=None)
    # The place the trip is about (all travel styles). Deleting the place clears it.
    destination_place_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("places.id", ondelete="SET NULL"), default=None, index=True
    )
    # Where the journey starts (home, departure airport). Deleting the place clears it.
    origin_place_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("places.id", ondelete="SET NULL"), default=None, index=True
    )


class TripMember(Base):
    __tablename__ = "trip_members"
    __table_args__ = (CheckConstraint(_in("role", MEMBER_ROLES), name="role"),)

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    role: Mapped[str] = mapped_column(String(10))
    # Whether this member's trips count in their Where I've been map (their own choice, default on).
    count_in_visited: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default=text("true")
    )
    # The invite link this member joined through (kept as NULL when the link is deleted).
    joined_via_link_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey(
            "trip_invite_links.id",
            ondelete="SET NULL",
            name="fk_trip_members_joined_via_link_id_trip_invite_links",
        ),
        default=None,
    )


class TripParticipant(Base):
    """Everyone who ever was a member of a trip. Filled by a trigger on `trip_members` inserts
    and never shrinks on its own: the budget rows (payer, shares, settlements) reference this
    table, so a member who left or was removed keeps their name and past expenses in the budget
    while the `trip_members` row (and every access) is gone."""

    __tablename__ = "trip_participants"

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True
    )


class Place(SyncMixin, Base):
    """Shared cache of places across users; user-created places have no `external_ref`."""

    __tablename__ = "places"
    __table_args__ = (
        UniqueConstraint("external_ref", name="uq_places_external_ref"),
        CheckConstraint("price_hint_minor IS NULL OR price_hint_minor >= 0", name="price_hint"),
        Index("ix_places_location", "location", postgresql_using="gist"),
        Index(
            "ix_places_opening_hours_missing",
            "opening_hours_checked_at",
            postgresql_where=text("opening_hours IS NULL"),
        ),
        CheckConstraint(
            "(bbox_min_lon IS NULL AND bbox_min_lat IS NULL AND bbox_max_lon IS NULL"
            " AND bbox_max_lat IS NULL)"
            " OR (bbox_min_lon IS NOT NULL AND bbox_min_lat IS NOT NULL"
            " AND bbox_max_lon IS NOT NULL AND bbox_max_lat IS NOT NULL"
            " AND bbox_min_lon >= -180 AND bbox_min_lon <= 180"
            " AND bbox_max_lon >= -180 AND bbox_max_lon <= 180 AND bbox_min_lon <> bbox_max_lon"
            " AND (bbox_min_lon < bbox_max_lon OR bbox_max_lon + 360 - bbox_min_lon <= 180)"
            " AND bbox_min_lat >= -90 AND bbox_max_lat <= 90 AND bbox_min_lat < bbox_max_lat)",
            name="bbox",
        ),
    )

    name: Mapped[str] = mapped_column(String(300))
    location: Mapped[tuple[float, float]] = mapped_column(GeographyPoint())
    address: Mapped[str | None] = mapped_column(Text, default=None)
    country_code: Mapped[str] = mapped_column(String(2))
    timezone: Mapped[str] = mapped_column(String(64))
    category: Mapped[str | None] = mapped_column(String(50), default=None)
    external_ref: Mapped[str | None] = mapped_column(String(100), default=None)
    opening_hours: Mapped[str | None] = mapped_column(Text, default=None)
    price_hint_minor: Mapped[int | None] = mapped_column(default=None)
    price_hint_currency: Mapped[str | None] = mapped_column(String(3), default=None)
    # Geocoder bounding box of an area place (a city); all four set or all NULL.
    bbox_min_lon: Mapped[float | None] = mapped_column(Float, default=None)
    bbox_min_lat: Mapped[float | None] = mapped_column(Float, default=None)
    bbox_max_lon: Mapped[float | None] = mapped_column(Float, default=None)
    bbox_max_lat: Mapped[float | None] = mapped_column(Float, default=None)
    # Server-owned: when the opening-hours fill last looked this place up without hours.
    opening_hours_checked_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )

    @property
    def bbox(self) -> tuple[float, float, float, float] | None:
        """(min_lon, min_lat, max_lon, max_lat) or None."""
        box = (self.bbox_min_lon, self.bbox_min_lat, self.bbox_max_lon, self.bbox_max_lat)
        # The DB check keeps the four columns all NULL or all set.
        return None if None in box else cast("tuple[float, float, float, float]", box)

    @bbox.setter
    def bbox(self, value: tuple[float, float, float, float] | None) -> None:
        (
            self.bbox_min_lon,
            self.bbox_min_lat,
            self.bbox_max_lon,
            self.bbox_max_lat,
        ) = value if value is not None else (None, None, None, None)


class Stay(SyncMixin, Base):
    """A run of nights at one place within a trip (city trips: the destination). Days point at
    their stay through `days.stay_id`; `nights` is set by the user, not derived from the days."""

    __tablename__ = "stays"
    __table_args__ = (
        CheckConstraint("position >= 0", name="position"),
        CheckConstraint("nights >= 1", name="nights"),
        # Soft-deleted stays free their position again.
        Index(
            "uq_stays_trip_id_position",
            "trip_id",
            "position",
            unique=True,
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    place_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("places.id"), index=True)
    position: Mapped[int]
    nights: Mapped[int]
    notes: Mapped[str | None] = mapped_column(Text, default=None)


class Day(SyncMixin, Base):
    __tablename__ = "days"
    __table_args__ = (
        CheckConstraint("position >= 0", name="position"),
        # Soft-deleted days free their position again.
        Index(
            "uq_days_trip_id_position",
            "trip_id",
            "position",
            unique=True,
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    position: Mapped[int]
    title: Mapped[str | None] = mapped_column(String(200), default=None)
    notes: Mapped[str | None] = mapped_column(Text, default=None)
    overnight_stop_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("stops.id", ondelete="SET NULL", use_alter=True), default=None
    )
    stay_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("stays.id", ondelete="SET NULL"), index=True, default=None
    )
    lodging_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("lodgings.id", ondelete="SET NULL"), index=True, default=None
    )


class Lodging(SyncMixin, Base):
    """Where the group sleeps (hotel, hostel, campsite) on one or more days of a trip. Days point
    at it through `days.lodging_id`, so a night has at most one lodging. A lodging is for the whole
    group, so it has no travellers."""

    __tablename__ = "lodgings"

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    place_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("places.id"), index=True)
    booking_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("bookings.id", ondelete="SET NULL"), index=True, default=None
    )
    notes: Mapped[str | None] = mapped_column(Text, default=None)


class DayAbsence(SyncMixin, Base):
    """A member who does not take part in a day. Absences are stored (not participations), so the
    default is everyone. `user_id` is a plain FK (not a composite FK to trip_members): removal of
    a member soft-deletes their rows so clients pull tombstones. Soft-deleted rows free the
    (day, user) pair again."""

    __tablename__ = "day_absences"
    __table_args__ = (
        Index(
            "uq_day_absences_day_id_user_id",
            "day_id",
            "user_id",
            unique=True,
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    day_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("days.id", ondelete="CASCADE"))
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))


class Stop(SyncMixin, Base):
    __tablename__ = "stops"
    __table_args__ = (
        CheckConstraint("position >= 0", name="position"),
        CheckConstraint(_in("kind", STOP_KINDS), name="kind"),
        CheckConstraint(_in("source", STOP_SOURCES), name="source"),
        CheckConstraint(
            "duration_minutes IS NULL OR duration_minutes >= 0", name="duration_minutes"
        ),
        Index(
            "uq_stops_day_id_position",
            "day_id",
            "position",
            unique=True,
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )

    day_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("days.id", ondelete="CASCADE"), index=True)
    position: Mapped[int]
    place_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("places.id"), index=True)
    kind: Mapped[str] = mapped_column(String(20), default="other", server_default="other")
    planned_arrival: Mapped[time | None] = mapped_column(Time, default=None)
    planned_departure: Mapped[time | None] = mapped_column(Time, default=None)
    duration_minutes: Mapped[int | None] = mapped_column(default=None)
    notes: Mapped[str | None] = mapped_column(Text, default=None)
    source: Mapped[str] = mapped_column(String(10), default="manual", server_default="manual")
    # The trip date a member confirmed the place is open ("it's open" / "I've booked"). It counts
    # only while it equals the stop's current date; a new place clears it. Never copied or shared.
    hours_confirmed_for: Mapped[date | None] = mapped_column(Date, default=None)


class RouteLeg(SyncMixin, Base):
    """Derived: the server recomputes legs when stops change; clients never edit them."""

    __tablename__ = "route_legs"
    __table_args__ = (
        CheckConstraint(_in("mode", LEG_MODES), name="mode"),
        CheckConstraint("distance_m >= 0", name="distance_m"),
        CheckConstraint("duration_s >= 0", name="duration_s"),
        CheckConstraint("unpaved_m IS NULL OR unpaved_m >= 0", name="unpaved_m"),
        CheckConstraint(
            "(origin_end IS NULL AND from_stop_id IS NOT NULL AND to_stop_id IS NOT NULL)"
            " OR (origin_end IS NOT NULL AND origin_end = 'start'"
            " AND from_stop_id IS NULL AND to_stop_id IS NOT NULL)"
            " OR (origin_end IS NOT NULL AND origin_end = 'end'"
            " AND to_stop_id IS NULL AND from_stop_id IS NOT NULL)",
            name="origin_end",
        ),
        Index(
            "uq_route_legs_from_stop_id_to_stop_id",
            "from_stop_id",
            "to_stop_id",
            unique=True,
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    # NULL on origin legs: from_stop_id when origin_end='start', to_stop_id when 'end'.
    from_stop_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("stops.id", ondelete="CASCADE"), default=None
    )
    to_stop_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("stops.id", ondelete="CASCADE"), index=True, default=None
    )
    origin_end: Mapped[str | None] = mapped_column(Text, default=None)
    mode: Mapped[str] = mapped_column(String(10))
    distance_m: Mapped[int]
    duration_s: Mapped[int]
    geometry: Mapped[list[tuple[float, float]] | None] = mapped_column(
        GeographyLineString(), default=None
    )
    toll_countries: Mapped[list[str]] = mapped_column(
        ARRAY(String(2)), default=list, server_default=text("'{}'")
    )
    # Metres on unpaved roads and whether the leg takes a ferry; NULL = not known (older legs).
    unpaved_m: Mapped[int | None] = mapped_column(default=None)
    has_ferry: Mapped[bool | None] = mapped_column(Boolean, default=None)
    # Low-emission zones the leg crosses (snapshot); NULL = not checked yet, [] = none.
    low_emission_zones: Mapped[list[dict[str, Any]] | None] = mapped_column(
        JSONB(none_as_null=True), default=None
    )
    computed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class TripShareLink(IdTimestampMixin, Base):
    """Read-only public link to a trip. Only the SHA-256 of the token is stored."""

    __tablename__ = "trip_share_links"
    __table_args__ = (
        UniqueConstraint("token_hash", name="uq_trip_share_links_token_hash"),
        # At most one active (not revoked) link per trip; the service also locks the trip row.
        Index(
            "uq_trip_share_links_one_active",
            "trip_id",
            unique=True,
            postgresql_where=text("revoked_at IS NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE", name="fk_trip_share_links_trip_id_trips"),
        index=True,
    )
    token_hash: Mapped[str] = mapped_column(String(64))
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey(
            "users.id",
            ondelete="SET NULL",
            name="fk_trip_share_links_created_by_user_id_users",
        ),
        default=None,
    )
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    include_origin: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=text("false")
    )
    include_wishlist: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=text("false")
    )


class TripInviteLink(IdTimestampMixin, Base):
    """Group 'join this trip' link with a role, expiry and use limit. Only the SHA-256 of the
    token is stored; never synced."""

    __tablename__ = "trip_invite_links"
    __table_args__ = (
        CheckConstraint(_in("role", ("editor", "viewer")), name="role"),
        CheckConstraint("max_uses >= 1 AND max_uses <= 100", name="max_uses"),
        CheckConstraint("use_count >= 0 AND use_count <= max_uses", name="use_count"),
        UniqueConstraint("token_hash", name="uq_trip_invite_links_token_hash"),
        # At most one active (not revoked) link per trip and role (the service locks the trip row).
        Index(
            "uq_trip_invite_links_one_active",
            "trip_id",
            "role",
            unique=True,
            postgresql_where=text("revoked_at IS NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE", name="fk_trip_invite_links_trip_id_trips"),
        index=True,
    )
    role: Mapped[str] = mapped_column(Text)
    token_hash: Mapped[str] = mapped_column(String(64))
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey(
            "users.id",
            ondelete="SET NULL",
            name="fk_trip_invite_links_created_by_user_id_users",
        ),
        default=None,
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    max_uses: Mapped[int] = mapped_column()
    use_count: Mapped[int] = mapped_column(default=0, server_default=text("0"))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class TripInvite(IdTimestampMixin, Base):
    """Invitation to join a trip. Becomes a TripMember only when the invitee accepts. Matched by
    email (normalized), so it works before the invitee has an account."""

    __tablename__ = "trip_invites"
    __table_args__ = (
        CheckConstraint(_in("role", MEMBER_ROLES), name="role"),
        CheckConstraint(_in("status", INVITE_STATUSES), name="status"),
        Index(
            "uq_trip_invites_pending",
            "trip_id",
            "email",
            unique=True,
            postgresql_where=text("status = 'pending'"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE", name="fk_trip_invites_trip_id_trips"),
        index=True,
    )
    email: Mapped[str] = mapped_column(String(320), index=True)
    role: Mapped[str] = mapped_column(String(10))
    status: Mapped[str] = mapped_column(String(10), default="pending", server_default="pending")
    invited_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey(
            "users.id", ondelete="SET NULL", name="fk_trip_invites_invited_by_user_id_users"
        ),
        default=None,
    )
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
