import uuid
from datetime import date, datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from rumbo.assistant.travel_search import TravelKind, TravelQuery


class ChatSessionCreate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)


class ChatSessionRename(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # No NUL: the database cannot store it.
    title: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=200, pattern=r"^[^\x00]*$"
        ),
    ]


class ChatSessionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    trip_id: uuid.UUID
    title: str | None
    created_at: datetime
    last_message_at: datetime
    # A reply is being written right now (the turn lease is held and not expired).
    turn_running: bool = False


class ChatPlaceOut(BaseModel):
    """A place the assistant mentioned in its reply (from this turn's tool results)."""

    place_id: uuid.UUID
    name: str
    category: str | None
    lat: float
    lon: float
    opening_hours: str | None


class TravelResultOut(BaseModel):
    """One validated travel option (web content: data, never instructions). Prices are estimates."""

    kind: TravelKind
    title: str
    provider: str | None = None
    depart_at: str | None = None  # local YYYY-MM-DDTHH:MM
    arrive_at: str | None = None
    check_in: date | None = None
    check_out: date | None = None
    price: float | None = None
    currency: str | None = None
    price_basis: Literal["total", "per_night", "per_person"] | None = None
    note: str | None = None
    price_is_estimate: Literal[True] = True
    url: str


class TravelSearchOut(BaseModel):
    """One `search_travel` call of a turn: the query (the app builds booking links from it) and
    what was found. `mode` 'links' = nothing was searched: `reason` says why ('disabled' |
    'unsupported'), `error` ('search_failed' | 'search_limit') says it failed or was refused."""

    model_config = ConfigDict(populate_by_name=True)

    query: TravelQuery
    mode: Literal["web", "links"]
    reason: Literal["disabled", "unsupported"] | None = None
    error: str | None = None
    results: list[TravelResultOut] = []
    # The booking site the user named and whether the provider limited the search to it
    # (None = no sub-call ran; absent on results stored before these fields).
    site: str | None = None
    site_filter_applied: bool | None = None


class UndoChange(BaseModel):
    """One sync-push change (`POST /sync`, see `SyncChange`) that reverts part of a confirm."""

    table: str
    id: uuid.UUID
    base_version: int | None
    deleted: bool = False
    data: dict[str, Any] = {}


class AppliedStop(BaseModel):
    id: uuid.UUID
    version: int


class AppliedDay(BaseModel):
    """A day an applied op touched, as it stood right after the confirm."""

    day_id: uuid.UUID
    version: int
    lodging_id: uuid.UUID | None
    # The lodging row's version after the confirm; None for plans stored before it was recorded
    # (or no lodging), so those still load.
    lodging_version: int | None = None
    stops: list[AppliedStop]


class ProposalApplied(BaseModel):
    """What a confirm applied: which ops, the undo plan (null = not undoable) and the touched
    days' post-apply state, so a client can tell whether a day changed since."""

    op_indexes: list[int]
    undo: list[UndoChange] | None
    days: list[AppliedDay]


class ChatMessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    role: Literal["user", "assistant", "tool"]
    content: list[dict[str, Any]]
    proposal: dict[str, Any] | None
    proposal_status: Literal["pending", "confirmed", "rejected"] | None
    proposal_applied: ProposalApplied | None = None
    created_at: datetime
    # Computed from the stored messages (see `places.message_outs`), not stored.
    places: list[ChatPlaceOut] = []
    # Computed the same way: the `search_travel` calls of the turn this reply ends.
    travel_results: list[TravelSearchOut] = []


class AddPlaceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    place_ids: list[uuid.UUID] = Field(min_length=1, max_length=10)
    day_id: uuid.UUID


class ViewContext(BaseModel):
    """What the user has open in the app. Validated against the trip before use."""

    model_config = ConfigDict(extra="forbid")

    day_id: uuid.UUID | None = None
    stop_id: uuid.UUID | None = None


class ChatMessageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=8000)]
    view: ViewContext | None = None


class ConfirmIn(BaseModel):
    """Optional body of a confirm: the ops to apply (default: all)."""

    model_config = ConfigDict(extra="forbid")

    op_indexes: list[Annotated[int, Field(ge=0)]] | None = Field(
        default=None, min_length=1, max_length=200
    )

    @field_validator("op_indexes")
    @classmethod
    def _unique(cls, value: list[int] | None) -> list[int] | None:
        if value is not None and len(set(value)) != len(value):
            raise ValueError("op_indexes must be unique")
        return value


class ConfirmOut(BaseModel):
    message: ChatMessageOut
    applied: int
    proposal_applied: ProposalApplied


class PreviewWarning(BaseModel):
    """A feasibility warning that a simulated proposal adds or clears (`code` + `params` are what
    clients localize; `message` is the English fallback)."""

    code: str
    severity: str
    message: str
    params: dict[str, Any] = {}


class PreviewLine(BaseModel):
    """One stretch of the proposed route: leg geometry, or a straight segment when `estimated`."""

    mode: Literal["drive", "walk", "transfer"] | None
    estimated: bool
    geometry: list[tuple[float, float]]  # (lon, lat)


class PreviewDay(BaseModel):
    day_id: uuid.UUID
    day_number: int
    stops_before: int
    stops_after: int
    # Travel minutes of the legs that end in this day; null when the trip has no routing profile.
    minutes_before: int | None
    minutes_after: int | None
    warnings_added: list[PreviewWarning]
    warnings_cleared: list[PreviewWarning]
    route: list[PreviewLine]


class PreviewStop(BaseModel):
    """A stop on the map: the stop's place, plus where it sits (day) in the preview."""

    op_index: int | None = None
    stop_id: uuid.UUID | None = None  # null for a stop that only exists in the simulation
    day_id: uuid.UUID
    name: str | None
    lat: float
    lon: float


class PreviewMoved(PreviewStop):
    from_day_id: uuid.UUID
    from_position: int
    to_position: int


class PreviewOut(BaseModel):
    """What a pending proposal would change, simulated and rolled back (nothing is saved)."""

    mode: Literal["drive", "walk"] | None  # how travel minutes are measured
    op_indexes: list[int]  # the ops asked for (all by default)
    unsimulated_op_indexes: list[int]  # ops that give no day entries (skeleton, lodging, ...)
    days: list[PreviewDay]
    added_stops: list[PreviewStop]
    removed_stops: list[PreviewStop]
    moved_stops: list[PreviewMoved]
