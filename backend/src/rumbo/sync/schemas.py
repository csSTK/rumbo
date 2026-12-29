import uuid
from datetime import date, datetime, time
from decimal import Decimal
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StringConstraints,
    computed_field,
    field_validator,
)

from rumbo.auth.schemas import CurrencyCode
from rumbo.bookings.schemas import BookingOut
from rumbo.budget.schemas import ShareOut
from rumbo.common.text import strip_unstorable_text
from rumbo.wishlist.schemas import clean_name

# One name per synced table; the registry in `tables.py` has one entry for each.
TableName = Literal[
    "trips",
    "days",
    "stays",
    "lodgings",
    "stops",
    "places",
    "bookings",
    "route_legs",
    "expenses",
    "settlements",
    "checklist_items",
    "wishlist_items",
    "journal_entries",
    "private_notes",
    "day_absences",
    "transport_status",
]
MAX_CHANGES = 500


class SyncRow(BaseModel):
    """Columns every synced table shares."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    version: int
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None


class TripRow(SyncRow):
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
    daily_budget_minor: int | None
    daily_budget_currency: str | None
    currency: str
    cover_image_url: str | None
    destination_place_id: uuid.UUID | None
    origin_place_id: uuid.UUID | None
    fuel_consumption_per_100: Decimal | None
    fuel_price: Decimal | None
    fuel_price_currency: str | None
    fuel_price_trip: Decimal | None
    fuel_price_rate_date: date | None


class DayRow(SyncRow):
    trip_id: uuid.UUID
    position: int
    title: str | None
    notes: str | None
    overnight_stop_id: uuid.UUID | None
    stay_id: uuid.UUID | None
    lodging_id: uuid.UUID | None


class LodgingRow(SyncRow):
    """The lodging only: its days are the day rows that carry its id in `lodging_id`."""

    trip_id: uuid.UUID
    place_id: uuid.UUID
    booking_id: uuid.UUID | None
    notes: str | None


class LodgingWrite(BaseModel):
    """Client-editable columns of a lodging (`trip_id` is consumed separately on create). Day
    membership is never sent here: clients send days with `lodging_id` as their own rows."""

    model_config = ConfigDict(extra="forbid")

    place_id: uuid.UUID
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    booking_id: uuid.UUID | None = None


class StayRow(SyncRow):
    trip_id: uuid.UUID
    place_id: uuid.UUID
    position: int
    nights: int
    notes: str | None


class StopRow(SyncRow):
    day_id: uuid.UUID
    position: int
    place_id: uuid.UUID
    kind: str
    planned_arrival: time | None
    planned_departure: time | None
    duration_minutes: int | None
    notes: str | None
    source: str


class PlaceRow(SyncRow):
    """No provider reference: that stays on the server."""

    name: str
    longitude: float
    latitude: float
    address: str | None
    country_code: str
    timezone: str
    category: str | None
    opening_hours: str | None
    price_hint_minor: int | None
    price_hint_currency: str | None
    # [min_lon, min_lat, max_lon, max_lat] of an area place (city), else null.
    bbox: tuple[float, float, float, float] | None


class LezSnapshot(BaseModel):
    osm_ref: str
    name: str | None = None
    country_code: str
    website: str | None = None


class RouteLegRow(SyncRow):
    trip_id: uuid.UUID
    # Origin legs (server-derived): from_stop_id is null for 'start', to_stop_id for 'end'.
    from_stop_id: uuid.UUID | None
    to_stop_id: uuid.UUID | None
    origin_end: Literal["start", "end"] | None
    mode: str
    distance_m: int
    duration_s: int
    geometry: list[tuple[float, float]] | None
    toll_countries: list[str]
    unpaved_m: int | None = None
    has_ferry: bool | None = None
    # Zones the leg crosses (snapshot): null = not checked, [] = none.
    low_emission_zones: list[LezSnapshot] | None = None
    computed_at: datetime


# Same shape as the API: `attachment_key` stays on the server, clients see `has_attachment`.
BookingRow = BookingOut


class ExpenseRow(SyncRow):
    """An expense with its full share list; any share change bumps the expense `version`."""

    trip_id: uuid.UUID
    day_id: uuid.UUID | None
    booking_id: uuid.UUID | None
    paid_by_user_id: uuid.UUID
    category: str
    amount_minor: int
    currency: str
    amount_trip_minor: int
    fx_rate: Decimal
    spent_on: date
    note: str | None
    split_method: str
    shares: list[ShareOut]


class SettlementRow(SyncRow):
    trip_id: uuid.UUID
    from_user_id: uuid.UUID
    to_user_id: uuid.UUID
    amount_minor: int
    currency: str
    settled_on: date


class ChecklistItemRow(SyncRow):
    """`checked_at` / `checked_by_user_id` are server-stamped: a client only says checked or not."""

    trip_id: uuid.UUID
    title: str
    category: str | None
    quantity: int | None
    assignee_user_id: uuid.UUID | None
    checked_at: datetime | None
    checked_by_user_id: uuid.UUID | None
    position: int
    # Set: a private item of this member (only they pull it); `private` mirrors it for clients.
    private_user_id: uuid.UUID | None

    @computed_field  # type: ignore[prop-decorator]
    @property
    def private(self) -> bool:
        return self.private_user_id is not None


class WishlistItemRow(SyncRow):
    """`added_by_user_id` is server-set (the creator), never changed by clients. The place reaches
    members as a `places` row."""

    trip_id: uuid.UUID
    place_id: uuid.UUID
    note: str | None
    category: str | None
    added_by_user_id: uuid.UUID | None
    position: int


class JournalEntryRow(SyncRow):
    """`author_user_id` is server-set (the creator) and never changed by clients."""

    day_id: uuid.UUID
    author_user_id: uuid.UUID | None
    text: str


JOURNAL_TEXT_MAX = 20000
JournalText = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=JOURNAL_TEXT_MAX)
]


class JournalEntryWrite(BaseModel):
    """Client-editable columns of a journal entry (`day_id` is consumed separately on create)."""

    model_config = ConfigDict(extra="forbid")

    text: JournalText


class PrivateNoteRow(SyncRow):
    """A private note: only its author ever receives it. `author_user_id` is server-set."""

    trip_id: uuid.UUID
    author_user_id: uuid.UUID
    day_id: uuid.UUID | None
    stop_id: uuid.UUID | None
    text: str


class PrivateNoteWrite(BaseModel):
    """Client-editable column of a private note (`trip_id`, `day_id`, `stop_id` are consumed
    separately on create; the target never changes)."""

    model_config = ConfigDict(extra="forbid")

    text: JournalText


class DayAbsenceRow(SyncRow):
    """A trip member who skips a day. Immutable: change it by deleting and creating again."""

    trip_id: uuid.UUID
    day_id: uuid.UUID
    user_id: uuid.UUID


class TransportStatusRow(SyncRow):
    """Live status of a transport booking (server-written, read-only for clients). The
    notification bookkeeping columns (`notified_*`) stay on the server."""

    booking_id: uuid.UUID
    trip_id: uuid.UUID
    carrier_code: str | None
    service_number: str | None
    service_date: date
    status: str
    scheduled_departure: datetime | None
    scheduled_arrival: datetime | None
    expected_departure: datetime | None
    expected_arrival: datetime | None
    departure_platform: str | None
    arrival_platform: str | None
    delay_minutes: int | None
    provider: str
    fetched_at: datetime


AnyRow = (
    TripRow
    | DayRow
    | StayRow
    | LodgingRow
    | StopRow
    | PlaceRow
    | BookingRow
    | RouteLegRow
    | ExpenseRow
    | SettlementRow
    | ChecklistItemRow
    | WishlistItemRow
    | JournalEntryRow
    | PrivateNoteRow
    | DayAbsenceRow
    | TransportStatusRow
)


class PlaceCreate(BaseModel):
    """Client-created place (no `external_ref`: provider places come from search)."""

    model_config = ConfigDict(extra="forbid")

    # Cleaned before the length check (invisible characters do not count).
    name: Annotated[
        str,
        StringConstraints(strip_whitespace=True, min_length=1, max_length=300),
        BeforeValidator(clean_name),
    ]
    longitude: Annotated[float, Field(ge=-180, le=180)]
    latitude: Annotated[float, Field(ge=-90, le=90)]
    address: (
        Annotated[str, StringConstraints(max_length=2000), BeforeValidator(clean_name)] | None
    ) = None
    country_code: Annotated[str, StringConstraints(pattern=r"^[A-Z]{2}$")]
    timezone: Annotated[str, StringConstraints(min_length=1, max_length=64)]
    category: (
        Annotated[str, StringConstraints(max_length=50), BeforeValidator(clean_name)] | None
    ) = None
    opening_hours: Annotated[str, StringConstraints(max_length=5000)] | None = None
    price_hint_minor: Annotated[int, Field(ge=0, le=2_000_000_000)] | None = None
    price_hint_currency: CurrencyCode | None = None


class Membership(BaseModel):
    trip_id: uuid.UUID
    role: Literal["owner", "editor", "viewer"]


class SyncPullResponse(BaseModel):
    """Changed rows per table plus the trips the caller can currently access.

    `memberships` is the full list on every pull: a trip the client holds that is missing here
    was deleted or the user lost access, so the client drops it and its children. A trip that
    appears here but is unknown to the client is fetched in full with `full_trips`.

    Paged: at most `limit` rows in total. While `has_more`, request again with the same `since`
    and `full_trips` and `after=next_page`; keep the cursor of the first page.
    """

    cursor: str
    has_more: bool = False
    next_page: str | None = None
    memberships: list[Membership]
    trips: list[TripRow]
    days: list[DayRow]
    stays: list[StayRow]
    lodgings: list[LodgingRow]
    stops: list[StopRow]
    places: list[PlaceRow]
    bookings: list[BookingRow]
    route_legs: list[RouteLegRow]
    transport_status: list[TransportStatusRow]
    expenses: list[ExpenseRow]
    settlements: list[SettlementRow]
    checklist_items: list[ChecklistItemRow]
    wishlist_items: list[WishlistItemRow]
    journal_entries: list[JournalEntryRow]
    private_notes: list[PrivateNoteRow]
    day_absences: list[DayAbsenceRow]


class SyncChange(BaseModel):
    """One row the client wants to write.

    `base_version` is the version the client last saw (null = create). `data` holds the row's
    client-editable columns; server-owned keys (id, version, timestamps, ...) are ignored. For
    updates only the keys that differ from the server row are applied.
    """

    model_config = ConfigDict(extra="forbid")

    table: TableName
    id: uuid.UUID
    base_version: Annotated[int, Field(ge=1)] | None = None
    deleted: bool = False
    data: dict[str, Any] = Field(default_factory=dict)

    @field_validator("data", mode="before")
    @classmethod
    def _clean_data(cls, value: Any) -> Any:
        # U+0000 and lone surrogates cannot be stored: clean this change, never fail the push.
        return strip_unstorable_text(value)


class UndoDelete(BaseModel):
    """`data` of a day or stop delete that undoes something: `undo_with` names the other changes
    of that undo (`table:id`). The server refuses all of them when the delete would destroy
    content (`undo_has_content`) or the row changed meanwhile (`undo_outdated`). Older servers
    ignore a delete's `data`; a delete without it behaves as before."""

    model_config = ConfigDict(extra="forbid")

    undo_with: list[
        Annotated[str, StringConstraints(pattern=r"^[a-z_]+:[0-9a-f-]{36}$", strict=True)]
    ] = Field(max_length=MAX_CHANGES)


class SyncPush(BaseModel):
    model_config = ConfigDict(extra="forbid")

    changes: list[SyncChange] = Field(max_length=MAX_CHANGES)


class ChangeResult(BaseModel):
    """`applied`: stored (or already identical); `row` is the server row.
    `conflict`: stale `base_version` or the id exists with other content; `row` is the current
    server row. `rejected`: not allowed or invalid; see `code` (forbidden, not_found, read_only,
    invalid, id_taken). `retry`: a temporary state of the server (a 429 or 5xx inside the change,
    e.g. FX_RATE_UNAVAILABLE); nothing was stored, `code` says why. The client keeps the change,
    holds what depends on it and sends it again later, without counting a failure. Clients that
    do not know `retry` treat it like `rejected`."""

    table: TableName
    id: uuid.UUID
    status: Literal["applied", "conflict", "rejected", "retry"]
    row: AnyRow | None = None
    code: str | None = None
    message: str | None = None


class SyncPushResponse(BaseModel):
    """No cursor: clients keep the cursor of their last pull."""

    results: list[ChangeResult]
