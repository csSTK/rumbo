import uuid
from datetime import date, datetime, time
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from rumbo.planner.draft_schemas import check_lodging_nights
from rumbo.planner.feasibility import Code, Params, Severity
from rumbo.pois.schemas import PlaceOut, PoiServicesOut
from rumbo.trips.itinerary_schemas import StopKind


class IssueOut(BaseModel):
    severity: Severity
    day_id: uuid.UUID | None
    stop_id: uuid.UUID | None
    code: Code
    message: str
    # Values behind `message` (day number, hours, names, ...) so clients can word it themselves.
    params: Params = {}


class DayWeatherOut(BaseModel):
    day_id: uuid.UUID
    date: date
    weather_code: int | None
    temp_max: float | None
    temp_min: float | None
    precipitation_mm: float | None
    precipitation_probability: int | None
    wind_gusts_kmh: float | None
    location_name: str | None


class StopEtaOut(BaseModel):
    stop_id: uuid.UUID
    arrival: time | None
    departure: time | None
    arrival_fixed: bool
    departure_fixed: bool
    duration_minutes: int
    duration_is_default: bool
    unknown: bool
    next_day: bool


class DayScheduleOut(BaseModel):
    day_id: uuid.UUID
    day_start: time
    stops: list[StopEtaOut]
    issues: list[IssueOut]


# --- Planner runs -----------------------------------------------------------------------------

RunKind = Literal["draft", "feasibility", "reflow", "import"]
RunStatus = Literal["running", "proposed", "applied", "discarded", "failed"]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Text = Annotated[str, StringConstraints(max_length=2_000)]


PlaceCheckReason = Literal["too_far", "name_mismatch"]
MAX_PLACE_ALTERNATIVES = 5


class PlaceAlternative(BaseModel):
    """Another geocoder result for a flagged place (`place_id` is its stored place row)."""

    model_config = ConfigDict(extra="forbid")

    place_id: uuid.UUID
    name: Name
    longitude: Annotated[float, Field(ge=-180, le=180)]
    latitude: Annotated[float, Field(ge=-90, le=90)]
    country: Annotated[str, StringConstraints(max_length=10)] = ""


class PlaceCheckFields(BaseModel):
    """Shared by draft stops, stays and lodgings (and so by reflow and fix proposals): a place
    the plausibility check flagged, with the alternatives to re-pick from. Both optional, so
    proposals stored before they existed still validate."""

    model_config = ConfigDict(extra="forbid")

    check_place: PlaceCheckReason | None = None
    alternatives: Annotated[list[PlaceAlternative], Field(max_length=MAX_PLACE_ALTERNATIVES)] = []


class PickPlaceRequest(BaseModel):
    """Re-pick a flagged place of a proposed run: the item (a stop: `day_index` + `stop_index`; a
    stay: `stay_index`; a lodging: `stay_index` + `lodging_index`) and one of its stored
    alternatives."""

    model_config = ConfigDict(extra="forbid")

    day_index: Annotated[int, Field(ge=0, le=59)] | None = None
    stop_index: Annotated[int, Field(ge=0, le=99)] | None = None
    stay_index: Annotated[int, Field(ge=0, le=59)] | None = None
    lodging_index: Annotated[int, Field(ge=0, le=59)] | None = None
    place_id: uuid.UUID

    @model_validator(mode="after")
    def _one_item(self) -> PickPlaceRequest:
        stop = (self.day_index is not None, self.stop_index is not None)
        if stop == (True, True):
            if self.stay_index is not None or self.lodging_index is not None:
                raise ValueError("name a stop, a stay or a lodging, not several")
        elif stop != (False, False):
            raise ValueError("a stop needs day_index and stop_index")
        elif self.stay_index is None:
            raise ValueError("name a stop, a stay or a lodging")
        return self


class DraftStop(PlaceCheckFields):
    """One proposed stop. `place_id` is a place the pipeline resolved (OpenStreetMap/MapTiler
    via our geocoder), never invented by the model; without one the stop is `unresolved`."""

    model_config = ConfigDict(extra="forbid")

    name: Name
    place_id: uuid.UUID | None = None
    unresolved: bool = False
    # The resolved place's coordinates, so the UI can draw the stop without a places lookup.
    longitude: Annotated[float, Field(ge=-180, le=180)] | None = None
    latitude: Annotated[float, Field(ge=-90, le=90)] | None = None
    kind: StopKind = "other"
    duration_minutes: Annotated[int, Field(ge=0, le=100_000)] | None = None
    reason: Text = ""
    # Reflow only: the live stop this entry keeps. Set by the pipeline, never from model output.
    kept_stop_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def _resolved_xor_flagged(self) -> DraftStop:
        if (self.place_id is None) != self.unresolved:
            raise ValueError("unresolved must be true exactly when place_id is missing")
        return self


class DraftDay(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Name | None = None
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    stops: Annotated[list[DraftStop], Field(max_length=100)] = []


class DraftLodging(PlaceCheckFields):
    """A proposed lodging for nights `first_night`..`last_night` (0-based, inclusive) of its stay.
    Only lodgings the pipeline resolved are kept, so `place_id` is always one the lodging search
    returned, never from the model."""

    model_config = ConfigDict(extra="forbid")

    name: Name
    place_id: uuid.UUID
    longitude: Annotated[float, Field(ge=-180, le=180)] | None = None
    latitude: Annotated[float, Field(ge=-90, le=90)] | None = None
    first_night: Annotated[int, Field(ge=0, le=59)]
    last_night: Annotated[int, Field(ge=0, le=59)]

    @model_validator(mode="after")
    def _ordered(self) -> DraftLodging:
        if self.last_night < self.first_night:
            raise ValueError("last_night must not be before first_night")
        return self


class DraftStay(PlaceCheckFields):
    """A proposed stay: `nights` consecutive proposal days at one place. Days belong to stays
    in order. `place_id` comes from the pipeline's geocoding, never from the model."""

    model_config = ConfigDict(extra="forbid")

    name: Name
    place_id: uuid.UUID | None = None
    unresolved: bool = False
    longitude: Annotated[float, Field(ge=-180, le=180)] | None = None
    latitude: Annotated[float, Field(ge=-90, le=90)] | None = None
    nights: Annotated[int, Field(ge=1, le=60)]
    # Lodgings on nights of this stay: inside the stay, no shared night.
    lodgings: Annotated[list[DraftLodging], Field(max_length=60)] = []

    @model_validator(mode="after")
    def _resolved_xor_flagged(self) -> DraftStay:
        if (self.place_id is None) != self.unresolved:
            raise ValueError("unresolved must be true exactly when place_id is missing")
        check_lodging_nights(self.nights, self.lodgings)
        return self


class DraftIssue(BaseModel):
    """A feasibility finding on the draft; days and stops are addressed by proposal index
    because they do not exist as rows yet."""

    model_config = ConfigDict(extra="forbid")

    severity: Severity
    day_index: int | None = None
    stop_index: int | None = None
    code: str = Field(max_length=100)
    message: Text
    params: Params = {}


class DraftProposal(BaseModel):
    """The `proposal` of a `draft` run. Stored validated; untrusted until applied."""

    model_config = ConfigDict(extra="forbid")

    days: Annotated[list[DraftDay], Field(max_length=60)] = []
    # Optional grouping of the days into stays (empty = plain days, as before).
    stays: Annotated[list[DraftStay], Field(max_length=60)] = []
    assumptions: Annotated[list[Text], Field(max_length=50)] = []
    issues: Annotated[list[DraftIssue], Field(max_length=200)] = []

    @model_validator(mode="after")
    def _nights_cover_the_days(self) -> DraftProposal:
        if self.stays and sum(s.nights for s in self.stays) != len(self.days):
            raise ValueError("the nights of all stays must add up to the number of days")
        return self


class ReflowStopVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID
    version: int


class ReflowProposal(DraftProposal):
    """The `proposal` of a `reflow` run: exactly one day replacing the stops of `day_id`.
    `day_version` and `base_stops` (id + version of the live stops when the run started) let
    apply detect that the day changed since (409)."""

    day_id: uuid.UUID
    day_version: int
    base_stops: Annotated[list[ReflowStopVersion], Field(max_length=200)] = []

    @model_validator(mode="after")
    def _one_day(self) -> ReflowProposal:
        if len(self.days) != 1:
            raise ValueError("a reflow proposal has exactly one day")
        return self


FixOpName = Literal["move", "remove"]
MAX_FIX_OPS = 5


class FixOp(BaseModel):
    """One change of a fix proposal on an EXISTING stop (ids set by the pipeline from the live
    trip, never from model output). `move` needs a target day; `position` None = at the end."""

    model_config = ConfigDict(extra="forbid")

    op: FixOpName
    stop_id: uuid.UUID
    stop_name: Annotated[str, StringConstraints(max_length=200)]
    day_id: uuid.UUID | None = None
    day_label: Annotated[str, StringConstraints(max_length=200)] | None = None
    position: Annotated[int, Field(ge=0, le=1_000)] | None = None

    @model_validator(mode="after")
    def _shape(self) -> FixOp:
        if self.op == "move" and self.day_id is None:
            raise ValueError("a move needs a target day")
        if self.op == "remove" and (self.day_id is not None or self.position is not None):
            raise ValueError("a remove has no target")
        return self


class FeasibilityProposal(BaseModel):
    """The `proposal` of a `feasibility` run: a few moves/removals of existing stops that fix
    one issue. `base_days`/`base_stops` (id + version of every involved day and its live stops
    when the run was made) let apply detect later edits (409)."""

    model_config = ConfigDict(extra="forbid")

    code: str = Field(max_length=100)
    message: Text
    ops: Annotated[list[FixOp], Field(min_length=1, max_length=MAX_FIX_OPS)]
    base_days: Annotated[list[ReflowStopVersion], Field(max_length=60)] = []
    base_stops: Annotated[list[ReflowStopVersion], Field(max_length=1_000)] = []

    @model_validator(mode="after")
    def _unique_stops(self) -> FeasibilityProposal:
        if len({o.stop_id for o in self.ops}) != len(self.ops):
            raise ValueError("a stop may appear in one op only")
        return self


class FixRequest(BaseModel):
    """Which current issue to fix (matched against a fresh feasibility check)."""

    model_config = ConfigDict(extra="forbid")

    code: Code
    day_id: uuid.UUID | None = None
    stop_id: uuid.UUID | None = None


class PlannerRunCreate(BaseModel):
    """`prompt` is required for every kind but `reflow` (optional instruction); `day_id` is
    required for, and only allowed on, `reflow`."""

    model_config = ConfigDict(extra="forbid")

    kind: RunKind = "draft"
    prompt: Annotated[str, StringConstraints(strip_whitespace=True, max_length=4_000)] = ""
    day_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def _kind_fields(self) -> PlannerRunCreate:
        if self.kind not in ("draft", "reflow"):
            raise ValueError(f"no pipeline runs kind {self.kind!r}")
        if self.kind == "reflow":
            if self.day_id is None:
                raise ValueError("day_id is required for a reflow run")
        else:
            if self.day_id is not None:
                raise ValueError("day_id is only allowed for a reflow run")
            if not self.prompt:
                raise ValueError("prompt is required")
        return self


class ImportTextRequest(BaseModel):
    """JSON body of the import endpoint (pasted text). The cap here only bounds the body; the
    importer's own limit gives the coded error."""

    model_config = ConfigDict(extra="forbid")

    text: Annotated[str, Field(max_length=200_000)]


class PlannerRunApply(BaseModel):
    """`days`: indexes into `proposal.days`; omitted = every day not applied yet."""

    model_config = ConfigDict(extra="forbid")

    days: Annotated[list[int], Field(min_length=1, max_length=60)] | None = None


class PlannerRunOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    trip_id: uuid.UUID
    kind: RunKind
    day_id: uuid.UUID | None = None
    status: RunStatus
    prompt: str
    proposal: dict[str, Any] | None
    model: str | None
    error: str | None
    error_code: str | None
    applied_days: list[int]
    created_by_user_id: uuid.UUID | None
    created_at: datetime
    updated_at: datetime


class OvernightCandidateOut(BaseModel):
    """A place to sleep near an overnight cut point."""

    place: PlaceOut
    category: str
    distance_m: int
    services: PoiServicesOut | None = None
    has_charger_nearby: bool = False


class OvernightNightOut(BaseModel):
    """One extra night of a split drive day."""

    index: int  # 1-based
    longitude: float
    latitude: float
    drive_minutes: int  # the drive that ends at this night
    stop_ids: list[uuid.UUID]  # stops reached on that drive
    candidates: list[OvernightCandidateOut]


class OvernightSuggestionsOut(BaseModel):
    travel_style: str
    limit_minutes: int
    total_minutes: int
    nights: list[OvernightNightOut]
    last_part_minutes: int  # the drive after the last night
    last_part_stop_ids: list[uuid.UUID]
