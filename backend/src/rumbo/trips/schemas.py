import uuid
from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    PositiveInt,
    StringConstraints,
    field_validator,
    model_validator,
)

from rumbo.auth.schemas import CurrencyCode
from rumbo.integrations.routing import MAX_MATRIX_POINTS

TravelStyle = Literal["road_trip", "backpacking", "city_trip"]
VehicleProfile = Literal["car", "camper", "ev", "motorbike"]
Role = Literal["owner", "editor", "viewer"]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
NonNegInt = Annotated[int, Field(ge=0, le=2_000_000_000)]
HeightM = Annotated[Decimal, Field(ge=1.5, le=4.5, decimal_places=2, max_digits=4)]
WidthM = Annotated[Decimal, Field(ge=1.5, le=3.0, decimal_places=2, max_digits=4)]
LengthM = Annotated[Decimal, Field(ge=2.5, le=20.0, decimal_places=2, max_digits=4)]
WeightT = Annotated[Decimal, Field(ge=0.5, le=40.0, decimal_places=1, max_digits=3)]


FuelConsumption = Annotated[Decimal, Field(gt=0, le=100, max_digits=6, decimal_places=2)]
FuelPrice = Annotated[Decimal, Field(gt=0, max_digits=10, decimal_places=4)]
# Server-owned: converted by the server, so a client that sends them is ignored.
FUEL_SERVER_FIELDS = ("fuel_price_trip", "fuel_price_rate_date")


def _check_dates(start: date | None, end: date | None) -> None:
    if start is not None and end is not None and end < start:
        raise ValueError("end_date must not be before start_date")


def _http_url(value: str | None) -> str | None:
    if value is not None and not value.startswith(("https://", "http://")):
        raise ValueError("cover_image_url must be an http(s) URL")
    return value


class DuplicateRequest(BaseModel):
    """Duplicate a trip: both fields optional (title defaults to the source title, no start date
    makes the copy undated)."""

    model_config = ConfigDict(extra="forbid")

    title: Title | None = None
    start_date: date | None = None


class TripCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Optional so offline clients can create trips with their own id.
    id: uuid.UUID | None = None
    title: Title
    start_date: date | None = None
    end_date: date | None = None
    travel_style: TravelStyle
    vehicle_profile: VehicleProfile | None = None
    max_drive_minutes_per_day: PositiveInt | None = None
    vehicle_height_m: HeightM | None = None
    vehicle_width_m: WidthM | None = None
    vehicle_length_m: LengthM | None = None
    vehicle_weight_t: WeightT | None = None
    ev_range_km: NonNegInt | None = None
    daily_budget_minor: NonNegInt | None = Field(
        default=None, description="Daily budget per person in minor units of daily_budget_currency."
    )
    daily_budget_currency: CurrencyCode | None = None
    # Defaults to the creator's home currency.
    currency: CurrencyCode | None = None
    cover_image_url: Annotated[str, StringConstraints(max_length=2000)] | None = None
    destination_place_id: uuid.UUID | None = None
    origin_place_id: uuid.UUID | None = None

    _check_url = field_validator("cover_image_url")(_http_url)

    def model_post_init(self, __context: object) -> None:
        _check_dates(self.start_date, self.end_date)


class TripUpdate(BaseModel):
    """PATCH body: only sent fields change. `title` and `travel_style` cannot be null."""

    model_config = ConfigDict(extra="forbid")

    title: Title | None = None
    start_date: date | None = None
    end_date: date | None = None
    travel_style: TravelStyle | None = None
    vehicle_profile: VehicleProfile | None = None
    max_drive_minutes_per_day: PositiveInt | None = None
    vehicle_height_m: HeightM | None = None
    vehicle_width_m: WidthM | None = None
    vehicle_length_m: LengthM | None = None
    vehicle_weight_t: WeightT | None = None
    ev_range_km: NonNegInt | None = None
    daily_budget_minor: NonNegInt | None = Field(
        default=None, description="Daily budget per person in minor units of daily_budget_currency."
    )
    daily_budget_currency: CurrencyCode | None = None
    # Rejected with 409 once the trip has expenses or settlements.
    currency: CurrencyCode | None = None
    cover_image_url: Annotated[str, StringConstraints(max_length=2000)] | None = None
    destination_place_id: uuid.UUID | None = None
    origin_place_id: uuid.UUID | None = None
    # Road trips with a vehicle only. The price currency defaults to the trip currency.
    fuel_consumption_per_100: FuelConsumption | None = None
    fuel_price: FuelPrice | None = None
    fuel_price_currency: CurrencyCode | None = None

    _check_url = field_validator("cover_image_url")(_http_url)

    @model_validator(mode="before")
    @classmethod
    def _drop_server_fields(cls, data: object) -> object:
        if isinstance(data, dict):
            return {k: v for k, v in data.items() if k not in FUEL_SERVER_FIELDS}
        return data

    def model_post_init(self, __context: object) -> None:
        for field in ("title", "travel_style", "currency"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} must not be null")
        _check_dates(self.start_date, self.end_date)


class OriginOut(BaseModel):
    """The trip origin's place, embedded so clients can draw it without a second request."""

    id: uuid.UUID
    name: str
    lat: float
    lon: float
    timezone: str


class TripOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    title: str
    start_date: date | None
    end_date: date | None
    travel_style: str
    vehicle_profile: str | None
    max_drive_minutes_per_day: int | None
    vehicle_height_m: float | None
    vehicle_width_m: float | None
    vehicle_length_m: float | None
    vehicle_weight_t: float | None
    ev_range_km: int | None
    daily_budget_minor: int | None = Field(
        description="Daily budget per person in minor units of daily_budget_currency."
    )
    daily_budget_currency: str | None
    currency: str
    cover_image_url: str | None
    destination_place_id: uuid.UUID | None
    origin_place_id: uuid.UUID | None
    fuel_consumption_per_100: Decimal | None = None
    fuel_price: Decimal | None = None
    fuel_price_currency: str | None = None
    fuel_price_trip: Decimal | None = Field(
        default=None, description="fuel_price in the trip currency (read-only, server-converted)."
    )
    fuel_price_rate_date: date | None = Field(
        default=None, description="Date of the exchange rate behind fuel_price_trip (read-only)."
    )
    origin: OriginOut | None = None
    version: int
    created_at: datetime
    updated_at: datetime
    role: Role


class InviteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: EmailStr
    role: Role

    @field_validator("email", mode="after")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return value.strip().lower()


class RoleUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: Role


class MemberOut(BaseModel):
    user_id: uuid.UUID
    email: str
    display_name: str
    role: Role


class FormerMemberOut(BaseModel):
    """Someone who left or was removed but still appears in the budget. Name only."""

    user_id: uuid.UUID
    name: str


class InviteOut(BaseModel):
    """A trip invite as the owner sees it. Deliberately has no user fields, so the response is
    the same whether or not the address has an account."""

    id: uuid.UUID
    email: str
    role: Role
    status: Literal["pending", "accepted", "declined", "revoked"]
    created_at: datetime


class InviteLinkCreate(BaseModel):
    """Create a group invite link: never the owner role; expiry from a fixed set."""

    model_config = ConfigDict(extra="forbid")

    role: Literal["editor", "viewer"]
    expires_in_days: Literal[1, 7, 14, 30] = 7
    max_uses: int = Field(default=20, ge=1, le=100)


class InviteLinkMember(BaseModel):
    user_id: uuid.UUID
    email: str
    display_name: str


class InviteLinkOut(BaseModel):
    """An active invite link as the owner sees it. Never carries the token or its hash."""

    id: uuid.UUID
    role: Literal["editor", "viewer"]
    expires_at: datetime
    max_uses: int
    use_count: int
    created_at: datetime
    members: list[InviteLinkMember]


class InviteLinkCreated(BaseModel):
    """Response of create and rotate: the only time the token and URL are shown."""

    id: uuid.UUID
    role: Literal["editor", "viewer"]
    expires_at: datetime
    max_uses: int
    use_count: int
    created_at: datetime
    token: str
    url: str


class InvitationOut(BaseModel):
    """A pending invite as the invitee sees it."""

    id: uuid.UUID
    trip_id: uuid.UUID
    trip_title: str
    role: Role
    invited_by_name: str | None
    created_at: datetime


class TransitPartOut(BaseModel):
    """One walking or public-transport section of a transit plan (never stored)."""

    mode: Literal["walk", "transit"]
    from_name: str | None
    to_name: str | None
    departure: datetime
    arrival: datetime
    duration_s: int
    distance_m: int | None = None
    line_short_name: str | None = None
    line_name: str | None = None
    transit_mode: Literal["bus", "tram", "subway", "rail", "ferry", "other"] | None = None
    headsign: str | None = None


class TravelMatrixIn(BaseModel):
    """Stops of one day (in the current order) and an optional start place for a travel-time
    matrix. No coordinates: they come from the stored places."""

    stop_ids: Annotated[list[uuid.UUID], Field(min_length=2, max_length=MAX_MATRIX_POINTS)]
    start_place_id: uuid.UUID | None = None

    @field_validator("stop_ids")
    @classmethod
    def _unique(cls, value: list[uuid.UUID]) -> list[uuid.UUID]:
        if len(set(value)) != len(value):
            raise ValueError("stop_ids must not contain duplicates")
        return value


class TravelMatrixOut(BaseModel):
    """`durations_s[i][j]` is the travel time in seconds from `point_ids[i]` to `point_ids[j]`
    (None: unreachable). `point_ids` is the start place id (if given) then the stop ids.
    Computed per request, never stored."""

    profile: str
    point_ids: list[uuid.UUID]
    durations_s: list[list[float | None]]


class TransitPlanOut(BaseModel):
    """A public-transport plan between two stops of a city trip. Computed per request and
    cached in memory only: never stored, synced or exported. `no_plan`: no connection found."""

    status: Literal["ok", "no_plan"]
    departure: datetime | None = None
    arrival: datetime | None = None
    duration_s: int | None = None
    transfers: int | None = None
    parts: list[TransitPartOut] | None = None
    sources_url: str


class MyMembershipOut(BaseModel):
    """My own membership of a trip. `count_in_visited` lives only here, never in the member list
    or the sync payload."""

    role: Role
    count_in_visited: bool


class MyMembershipUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    count_in_visited: bool
