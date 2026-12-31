"""Proposal tools. They validate and return a proposal object; they never write.

The orchestrator stores the proposal on the assistant message. It is applied only after the
user taps Confirm (see the confirm endpoint), re-validated against the then-current trip.
"""

import uuid
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
    model_validator,
)
from sqlalchemy import or_, select

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError
from rumbo.assistant.tools.read import Args
from rumbo.auth.models import User
from rumbo.auth.schemas import CurrencyCode
from rumbo.bookings.schemas import Provider
from rumbo.budget.fx import MINOR_UNIT_EXPONENTS
from rumbo.budget.schemas import Category, Minor, Note, ShareIn, SplitMethod
from rumbo.checklist.models import ChecklistItem
from rumbo.checklist.prompts import MAX_SUGGESTIONS
from rumbo.checklist.suggestions import SuggestionItem, automatic_context, main_place, normalize
from rumbo.trips import itinerary_service, lodgings_service, stays_service
from rumbo.trips import places as places_service
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import (
    DayTitle,
    LodgingDayIds,
    Minutes,
    Nights,
    Position,
    StopKind,
)
from rumbo.trips.models import Day, Place, Stay, Trip, TripMember
from rumbo.trips.stay_order import live_stays

MAX_OPS = 30
MAX_STAY_NIGHTS = 60
MAX_STORED_OPS = 200  # with the server's moves; confirm takes no more indexes (`ConfirmIn`)


class _Op(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AddStop(_Op):
    op: Literal["add_stop"]
    day_id: uuid.UUID
    place_id: uuid.UUID = Field(
        description="A place_id from search_places or search_nearby, or used in this trip."
    )
    kind: StopKind = "other"
    position: Position | None = Field(default=None, description="0-based; default: append.")
    duration_minutes: Minutes | None = None


class MoveStop(_Op):
    op: Literal["move_stop"]
    stop_id: uuid.UUID
    day_id: uuid.UUID | None = Field(default=None, description="Target day; default: same day.")
    position: Position | None = Field(default=None, description="0-based position in the day.")


class RemoveStop(_Op):
    op: Literal["remove_stop"]
    stop_id: uuid.UUID


class RenameDay(_Op):
    op: Literal["rename_day"]
    day_id: uuid.UUID
    title: DayTitle


class SetStayNights(_Op):
    op: Literal["set_stay_nights"]
    stay_id: uuid.UUID
    nights: Annotated[int, Field(ge=1, le=MAX_STAY_NIGHTS, description="New number of nights.")]


class AddStay(_Op):
    """A new stay (a run of nights at one place). It takes the earliest stay-less days of a
    dated trip first, then appends days. Skeleton ops are never mixed with day-level ops."""

    op: Literal["add_stay"]
    place_id: uuid.UUID = Field(description="A place_id from search_places (a city or area).")
    nights: Nights = Field(description="Number of nights, 1 to 365.")
    position: Position | None = Field(
        default=None, description="0-based stay order; default: after the stays that have days."
    )


ESTIMATED_NOTES = {
    "en": "Estimated times, replace them with your booking.",
    "de": "Geschätzte Zeiten, ersetze sie durch deine Buchung.",
    "es": "Horarios estimados, sustitúyelos por tu reserva.",
    "fr": "Horaires estimés, remplace-les par ta réservation.",
}
EstimatedNote = Literal[
    "Estimated times, replace them with your booking.",
    "Geschätzte Zeiten, ersetze sie durch deine Buchung.",
    "Horarios estimados, sustitúyelos por tu reserva.",
    "Horaires estimés, remplace-les par ta réservation.",
]
LOCAL_FORMAT = "%Y-%m-%dT%H:%M"


def _local_time(value: str) -> str:
    try:
        datetime.strptime(value, LOCAL_FORMAT)
    except ValueError:
        raise ValueError("must be a real local date and time like 2027-05-05T22:00") from None
    return value


LocalDateTime = Annotated[
    str,
    StringConstraints(pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$"),
    AfterValidator(_local_time),
]
Endpoint = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]


class AddTransport(_Op):
    """A flight, train, bus or ferry between two stays (or the trip origin) as a booking. Times
    are local in each place's zone. Never a train or flight number. Skeleton op: it may be
    batched with add_stay ops (then `op:N` names the add_stay at index N) and never with
    day-level ops."""

    op: Literal["add_transport"]
    mode: Literal["flight", "train", "bus", "ferry"]
    from_ref: Endpoint = Field(
        description="Where it starts: a stay id from get_trip, 'origin' (the trip origin) or "
        "'op:N' (the add_stay at 0-based index N earlier in this proposal)."
    )
    to_ref: Endpoint = Field(description="Where it ends: same kinds as from_ref.")
    departs_at: LocalDateTime = Field(
        description="Local departure time at the start place, YYYY-MM-DDTHH:MM."
    )
    arrives_at: LocalDateTime = Field(
        description="Local arrival time at the end place, YYYY-MM-DDTHH:MM."
    )
    carrier: Provider = Field(default=None, description="Optional carrier name, never a number.")
    estimated: bool = Field(
        default=False,
        description="True when the user gave no times and you chose typical ones.",
    )
    note: EstimatedNote | None = Field(
        default=None, description="Leave unset: the server sets it when estimated is true."
    )


class AddChecklistItems(_Op):
    op: Literal["add_checklist_items"]
    items: list[SuggestionItem] = Field(min_length=1, max_length=MAX_SUGGESTIONS)


class SetLodging(_Op):
    """Create a lodging on days, move or re-place an existing one (`lodging_id`), or remove it
    (`remove`). Applied alone in a proposal: the lodgings service commits by itself."""

    op: Literal["set_lodging"]
    lodging_id: uuid.UUID | None = Field(
        default=None, description="An existing lodging from get_trip to move, change or remove."
    )
    place_id: uuid.UUID | None = Field(
        default=None, description="A place_id from search_accommodation (not with remove)."
    )
    day_ids: LodgingDayIds | None = Field(
        default=None, description="Consecutive day ids that sleep here (not with remove)."
    )
    remove: bool = False

    @model_validator(mode="after")
    def _shape(self) -> SetLodging:
        if self.remove:
            if self.lodging_id is None or self.place_id is not None or self.day_ids is not None:
                raise ValueError("remove needs only lodging_id")
        elif self.place_id is None or self.day_ids is None:
            raise ValueError("place_id and day_ids are required unless remove is true")
        return self


class AddExpense(_Op):
    """Create an expense. Applied alone in a proposal: the budget service commits by itself."""

    op: Literal["add_expense"]
    day_id: uuid.UUID | None = None
    paid_by_user_id: uuid.UUID | None = None  # default: the user who confirms
    category: Category
    amount_minor: Minor
    currency: CurrencyCode
    spent_on: date
    note: Note | None = None
    split_method: SplitMethod = "none"
    shares: list[ShareIn] = Field(default_factory=list, max_length=100)


# What `propose_changes` accepts (itinerary edits only) and what may be stored and applied.
ItineraryOp = Annotated[
    AddStop | MoveStop | RemoveStop | RenameDay | SetStayNights | AddStay | AddTransport,
    Field(discriminator="op"),
]
Op = Annotated[
    AddStop
    | MoveStop
    | RemoveStop
    | RenameDay
    | SetStayNights
    | AddStay
    | AddTransport
    | AddChecklistItems
    | SetLodging
    | AddExpense,
    Field(discriminator="op"),
]


MIXED_SKELETON_MESSAGE = (
    "Stays and transport (add_stay, add_transport) cannot be combined with day-level "
    "operations (add_stop, move_stop, remove_stop, rename_day, set_stay_nights) in one "
    "proposal: the days do not exist yet. Propose the stays and transport alone, and send the "
    "day-level operations after the user confirmed."
)


def mixes_skeleton(ops: Iterable[Any]) -> bool:
    """True when the ops hold a skeleton op (add_stay, add_transport) next to anything else."""
    kinds = [isinstance(op, AddStay | AddTransport) for op in ops]
    return any(kinds) and not all(kinds)


class TransportProblem(Exception):
    """Why an add_transport op cannot apply; the message is safe to show to the model."""


@dataclass(frozen=True)
class TransportPlan:
    from_place: Place
    to_place: Place
    starts_at: datetime
    ends_at: datetime


async def _endpoint(db: Any, trip: Trip, ops: list[Any], index: int, ref: str) -> Place:
    """The place of one add_transport end: the trip origin, the place of an earlier add_stay of
    the same proposal (`op:N`) or of a live stay of this trip."""
    place_id: uuid.UUID | None
    if ref == "origin":
        place_id = trip.origin_place_id
        if place_id is None:
            raise TransportProblem("This trip has no origin: use a stay id or 'op:N'.")
    elif ref.startswith("op:"):
        n = ref[3:]
        earlier = ops[int(n)] if n.isdigit() and int(n) < index else None
        if not isinstance(earlier, AddStay):
            raise TransportProblem(
                f"{ref} must name an earlier add_stay operation of this proposal (0-based index)."
            )
        place_id = earlier.place_id
    else:
        place_id = None
        try:
            stay_id = uuid.UUID(ref)
        except ValueError:
            stay_id = None
        for stay in await stays_service.list_stays(db, trip.id) if stay_id else []:
            if stay.id == stay_id:
                place_id = stay.place_id
        if place_id is None:
            raise TransportProblem(
                f"{ref} is not a stay of this trip: use a stay id from get_trip, 'origin' or "
                "'op:N'."
            )
    place: Place | None = await db.scalar(
        select(Place).where(Place.id == place_id, Place.deleted_at.is_(None))
    )
    if place is None:
        raise TransportProblem(f"{ref}: the place no longer exists.")
    if place.timezone is None:
        raise TransportProblem(f"{place.name} has no known time zone, so no times can be set.")
    return place


def _local_instant(value: str, place: Place) -> datetime:
    """A local date-time in the place's zone; a bad zone or a time that does not exist there
    (DST gap) is a TransportProblem."""
    try:
        zone = ZoneInfo(place.timezone or "UTC")
    except ZoneInfoNotFoundError, ValueError, OSError:
        raise TransportProblem(f"{place.name} has an unusable time zone.") from None
    naive = datetime.strptime(value, LOCAL_FORMAT)
    local = naive.replace(tzinfo=zone)
    if local.astimezone(UTC).astimezone(zone).replace(tzinfo=None) != naive:
        raise TransportProblem(f"{value} does not exist in {place.name} (clock change).")
    return local


async def plan_transport(
    db: Any, access: TripAccess, ops: list[Any], index: int, appended: int
) -> TransportPlan:
    """Validate the add_transport op at `ops[index]` against the current trip (plus the days
    the proposal's add_stay ops would append) and return the places and UTC instants."""
    op = ops[index]
    trip = access.trip
    start = await _endpoint(db, trip, ops, index, op.from_ref)
    end = await _endpoint(db, trip, ops, index, op.to_ref)
    if start.id == end.id:
        raise TransportProblem("from_ref and to_ref must differ.")
    departs = _local_instant(op.departs_at, start)
    arrives = _local_instant(op.arrives_at, end)
    starts_at, ends_at = departs.astimezone(UTC), arrives.astimezone(UTC)
    if ends_at <= starts_at:
        raise TransportProblem("The arrival must be after the departure (local times).")
    if trip.start_date is not None and trip.end_date is not None:
        first = trip.start_date - timedelta(days=1)
        last = trip.end_date + timedelta(days=appended + 1)
        if not first <= departs.date() <= last:
            raise TransportProblem(
                f"The departure date is outside the trip ({trip.start_date} to "
                f"{trip.end_date + timedelta(days=appended)}, one day more on either side)."
            )
    return TransportPlan(start, end, starts_at, ends_at)


async def plan_stays(db: Any, access: TripAccess, ops: Iterable[AddStay]) -> list[dict[str, int]]:
    """Dry run of `stays_service.create_stay(fill_stayless=True)` for the ops in order, on
    copies of the live days and stays (nothing is written): per op the 1-based numbers of the
    first and last day it takes and how many days get appended."""
    trip_id = access.trip.id
    stays = await live_stays(db, trip_id)
    live = [
        Day(id=d.id, position=d.position, stay_id=d.stay_id)
        for d in await itinerary_service.live_days(db, trip_id)
    ]
    travel = await stays_service.create_fill_travel_days(db, access)
    plan: list[dict[str, int]] = []
    for op in ops:
        new = Stay(id=uuid.uuid4())
        fp = stays_service.plan_fill(stays, live, travel, new, op.nights, op.position)
        for day in fp.fill:
            day.stay_id = new.id
        if fp.extra > 0:
            live[fp.index : fp.index] = [
                Day(id=uuid.uuid4(), stay_id=new.id) for _ in range(fp.extra)
            ]
            for i, day in enumerate(live):
                day.position = i
        stays = fp.order
        own = [d.position + 1 for d in live if d.stay_id == new.id]
        plan.append({"first": own[0], "last": own[-1], "appended": fp.extra})
    return plan


def transport_display(op: AddTransport, plan: TransportPlan) -> dict[str, Any]:
    """The card text params of an add_transport: confirm compares the ids and instants."""
    return describe(
        "add_transport",
        mode=op.mode,
        **{"from": plan.from_place.name, "to": plan.to_place.name},
        from_place_id=str(plan.from_place.id),
        to_place_id=str(plan.to_place.id),
        departs=op.departs_at,
        arrives=op.arrives_at,
        from_zone=plan.from_place.timezone,
        to_zone=plan.to_place.timezone,
        starts_at=plan.starts_at.isoformat(),
        ends_at=plan.ends_at.isoformat(),
        estimated=op.estimated,
        carrier=op.carrier,
    )


def stay_place_problem(
    op: AddStay, trip_places: set[uuid.UUID], known_place_ids: set[uuid.UUID]
) -> str | None:
    if op.place_id not in trip_places and op.place_id not in known_place_ids:
        return "Place unknown: use a place_id from search_places."
    return None


def lodging_problem(
    op: SetLodging,
    days: dict[uuid.UUID, Any],
    lodgings: dict[uuid.UUID, Any],
    allowed_places: set[uuid.UUID],
) -> str | None:
    """Why `op` cannot apply to the current trip, or None. `days` are the live DayOut by id,
    `lodgings` the live LodgingOut by id, `allowed_places` the place ids the model may use
    (search results and places already used by the trip)."""
    if op.lodging_id is not None and op.lodging_id not in lodgings:
        return "Lodging not found in this trip."
    if op.remove:
        return None
    if op.place_id not in allowed_places:
        return "Place unknown: use a place_id from search_accommodation."
    chosen = []
    for day_id in op.day_ids or []:
        if day_id not in days:
            return "Day not found in this trip."
        chosen.append(days[day_id])
    if len({d.id for d in chosen}) != len(chosen):
        return "day_ids must not repeat."
    chosen.sort(key=lambda d: d.position)
    if any(b.position != a.position + 1 for a, b in zip(chosen, chosen[1:], strict=False)):
        return "day_ids must be consecutive days."
    for d in chosen:
        if d.lodging_id not in (None, op.lodging_id):
            return (
                f"Day {d.position + 1} already has another lodging: remove it or move it "
                "with its lodging_id first."
            )
    return None


async def expense_problem(
    db: Any, trip_id: uuid.UUID, op: AddExpense, payer: uuid.UUID
) -> str | None:
    """Why `op` cannot be created in the current trip, or None. `payer` is the paying member
    (the op's own or, by default, the user who confirms)."""
    if op.currency not in MINOR_UNIT_EXPONENTS:
        return f"Unsupported currency: {op.currency}."
    members = set(await db.scalars(select(TripMember.user_id).where(TripMember.trip_id == trip_id)))
    if payer not in members:
        return "paid_by_user_id must be a member of this trip (see get_budget_summary)."
    if op.day_id is not None and not await db.scalar(
        select(Day.id).where(Day.id == op.day_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
    ):
        return "Day not found in this trip."
    users = [s.user_id for s in op.shares]
    if len(set(users)) != len(users):
        return "A member can appear only once in shares."
    if not set(users) <= members:
        return "shares can only name trip members (see get_budget_summary)."
    if op.split_method == "none" and op.shares:
        return "split_method 'none' takes no shares."
    if op.split_method == "shares" and (not op.shares or any(s.weight is None for s in op.shares)):
        return "split_method 'shares' needs a weight for every member."
    if op.split_method == "exact":
        if not op.shares or any(s.amount_minor is None for s in op.shares):
            return "split_method 'exact' needs an amount for every member."
        if sum(s.amount_minor or 0 for s in op.shares) != op.amount_minor:
            return "The exact amounts must add up to amount_minor."
    return None


def format_amount(amount_minor: int, currency: str) -> str:
    exponent = MINOR_UNIT_EXPONENTS.get(currency, 2)
    if exponent == 0:
        return str(amount_minor)
    whole, frac = divmod(amount_minor, 10**exponent)
    return f"{whole}.{frac:0{exponent}d}"


class ProposeExpenseArgs(Args):
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this adds.")
    category: Category
    amount_minor: Minor = Field(description="Amount in minor units (cents) of `currency`.")
    currency: CurrencyCode = Field(description="ISO 4217 code, e.g. EUR.")
    spent_on: date = Field(description="YYYY-MM-DD.")
    day_id: uuid.UUID | None = Field(default=None, description="A day id from get_trip.")
    paid_by_user_id: uuid.UUID | None = Field(
        default=None, description="A member user_id from get_budget_summary; default: the user."
    )
    note: Note | None = None
    split_method: SplitMethod = Field(
        default="none",
        description="none, equal (empty shares: all members), shares (weights) or exact.",
    )
    shares: list[ShareIn] = Field(default_factory=list, max_length=100)


async def _display_names(ctx: ToolContext) -> dict[uuid.UUID, str | None]:
    """Trip member id -> display name (None without one); the card resolves who is who by id."""
    rows = await ctx.db.execute(
        select(User.id, User.display_name)
        .join(TripMember, TripMember.user_id == User.id)
        .where(TripMember.trip_id == ctx.trip.id)
    )
    return {uid: name or None for uid, name in rows}


async def propose_expense(ctx: ToolContext, args: ProposeExpenseArgs) -> Output:
    try:
        op = AddExpense(op="add_expense", **args.model_dump(exclude={"summary"}, exclude_none=True))
    except ValidationError as exc:
        raise ToolError(f"Invalid arguments: {exc.errors()[0]['msg']}") from None
    problem = await expense_problem(
        ctx.db, ctx.trip.id, op, op.paid_by_user_id or ctx.access.user.id
    )
    if problem is not None:
        raise ToolError(problem)
    amount = format_amount(op.amount_minor, op.currency)
    item = op.model_dump(mode="json", exclude_none=True)
    item["label"] = f"Add expense: {amount} {op.currency} ({op.category})"
    payer_id = op.paid_by_user_id or ctx.access.user.id
    # Display names only (None without one): the card resolves who is who from the user ids with the
    # trip members, so no English placeholder is stored.
    names = await _display_names(ctx)
    payer = names.get(payer_id)
    item["label"] += f" on {op.spent_on.isoformat()}" + (f", paid by {payer}" if payer else "")
    extra: dict[str, Any] = {}
    if op.note:
        extra["note"] = op.note
    if op.day_id is not None:
        day = await ctx.db.get(Day, op.day_id)
        if day is not None:
            extra["day"] = day.position + 1
    if op.split_method != "none":
        # The card names who shares and how much: an equal split without shares is everyone.
        rows = op.shares or [ShareIn(user_id=uid) for uid in names]
        extra["shares"] = [
            {
                "user_id": str(s.user_id),
                **({"name": names[s.user_id]} if names.get(s.user_id) else {}),
                **(
                    {"amount": format_amount(s.amount_minor, op.currency)}
                    if s.amount_minor is not None
                    else {}
                ),
                **({"weight": s.weight} if s.weight is not None else {}),
            }
            for s in rows
        ]
    shown = describe(
        "add_expense" if op.split_method == "equal" else "add_expense_split",
        amount=amount,
        currency=op.currency,
        category=op.category,
        date=op.spent_on.isoformat(),
        payer_id=str(payer_id),
        **({"payer": payer} if payer else {}),
        split=op.split_method,
        **extra,
    )
    return Output(
        {
            "status": "proposal_created",
            "message": "The proposal is shown to the user as a card. Nothing is saved until "
            "the user confirms; tell them what you propose and ask them to confirm.",
        },
        {"summary": args.summary, "ops": [item], "display": [shown]},
    )


class ProposeChangesArgs(Args):
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this change does.")
    ops: list[ItineraryOp] = Field(min_length=1, max_length=MAX_OPS)
    without_stays: bool = Field(
        default=False,
        description=(
            "Set true only when the user said they want no stays (cities with nights) on this "
            "dated trip, so day-level edits may go on days that have none."
        ),
    )


STAYS_FIRST_MESSAGE = (
    "This dated trip has no stays, so these days would all sit under 'Other days'. Offer the "
    "stays first: propose add_stay ops (place_id from search_places, nights) for the cities of "
    "the days in one propose_changes call, and add the stops and day titles after the user "
    "confirmed. Only when the user said they want no stays, repeat this call with "
    "without_stays=true."
)


def needs_stays_first(trip: Trip, days: Iterable[Any], stays: Iterable[Any], args: Any) -> bool:
    """A dated trip with no stays at all: add_stop and rename_day on its days would leave them
    all without a stay, so the stays are offered first (unless the user declined them)."""
    if trip.start_date is None or args.without_stays or any(True for _ in stays):
        return False
    stayless = {d.id for d in days if d.stay_id is None}
    return any(isinstance(o, AddStop | RenameDay) and o.day_id in stayless for o in args.ops)


def doomed_days(days: Iterable[Any], ops: Iterable[Any]) -> set[uuid.UUID]:
    """Ids of the days that the proposal's nights changes soft-delete: a stay's live days
    beyond its new nights (as `stays_service` does, whatever the stay row's nights say).
    Other ops must not target them: the rows are gone once the change is applied."""
    gone: set[uuid.UUID] = set()
    for op in ops:
        if isinstance(op, SetStayNights):
            own = [d.id for d in days if d.stay_id == op.stay_id]
            gone.update(own[op.nights :])
    return gone


def doomed_targets(
    ops: Iterable[Any], stops: dict[uuid.UUID, Any], doomed: set[uuid.UUID]
) -> set[uuid.UUID]:
    """The removed days that some op targets (adds, renames, reorders or moves a stop to).
    Moving or removing a stop FROM a removed day targets nothing and is allowed."""
    out: set[uuid.UUID] = set()
    for op in ops:
        if isinstance(op, AddStop | RenameDay):
            out.add(op.day_id)
        elif isinstance(op, MoveStop):
            if op.day_id is not None:
                out.add(op.day_id)
            elif op.stop_id in stops:
                out.add(stops[op.stop_id].day_id)
    return out & doomed


async def _resulting_stays(
    ctx: ToolContext, days: dict[uuid.UUID, Any], stays: list[Any], ops: list[Any]
) -> tuple[list[dict[str, Any]], dict[uuid.UUID, int], int]:
    """Dry run of the proposal's nights changes: per stay its new nights, day range and dates,
    the new number of every kept day and the new number of days."""
    order = [Day(id=d.id, stay_id=d.stay_id) for d in days.values()]  # copies, never saved
    travel = await stays_service.fill_travel_days(ctx.db, ctx.access)  # None: undated, no take-over
    travel_ids = {d.id for d in days.values() if travel is not None and d.position in travel}
    for op in ops:
        if not isinstance(op, SetStayNights):
            continue
        own = [i for i, d in enumerate(order) if d.stay_id == op.stay_id]
        if op.nights < len(own):
            gone = set(own[op.nights :])
            order = [d for i, d in enumerate(order) if i not in gone]
            continue
        if own:
            at = own[-1] + 1
        else:  # where `stays_service.update_stay` puts the days of a stay without any
            position = next(i for i, s in enumerate(stays) if s.id == op.stay_id)
            at = stays_service._block_index(stays[position + 1 :], order)
        taken = (
            []
            if travel is None
            else stays_service.take_over(
                order, at, op.nights - len(own), lambda d: d.id in travel_ids
            )
        )
        for day in taken:  # kept days without a stay come first, as `update_stay` does
            day.stay_id = op.stay_id
        at += len(taken)
        order[at:at] = [
            Day(id=uuid.uuid4(), stay_id=op.stay_id)
            for _ in range(op.nights - len(own) - len(taken))
        ]
    start = ctx.trip.start_date
    out: list[dict[str, Any]] = []
    for stay in stays:
        numbers = [i + 1 for i, d in enumerate(order) if d.stay_id == stay.id]
        if not numbers:
            continue
        place = await ctx.db.get(Place, stay.place_id)
        row: dict[str, Any] = {
            "name": place.name if place else None,
            "nights": len(numbers),
            "first_day": numbers[0],
            "last_day": numbers[-1],
        }
        if start is not None:  # leave: the morning after the last night
            row["arrive"] = (start + timedelta(days=numbers[0] - 1)).isoformat()
            row["leave"] = (start + timedelta(days=numbers[-1])).isoformat()
        out.append(row)
    return out, {d.id: i + 1 for i, d in enumerate(order)}, len(order)


async def propose_changes(ctx: ToolContext, args: ProposeChangesArgs) -> Output:
    days = {d.id: d for d in await itinerary_service.list_days(ctx.db, ctx.trip.id)}
    stops = {s.id: s for d in days.values() for s in d.stops}
    trip_places = {s.place_id for s in stops.values()}
    touched: set[uuid.UUID] = set()
    renamed: set[uuid.UUID] = set()
    stay_places = {s.place_id for s in await stays_service.list_stays(ctx.db, ctx.trip.id)}
    ops: list[dict[str, Any]] = []
    display: list[dict[str, Any]] = []

    def day(day_id: uuid.UUID) -> Any:
        if day_id not in days:
            raise ToolError("Day not found in this trip.")
        return days[day_id]

    def stop(stop_id: uuid.UUID) -> Any:
        if stop_id not in stops:
            raise ToolError("Stop not found in this trip.")
        if stop_id in touched:
            raise ToolError("A stop can be changed by only one operation per proposal.")
        touched.add(stop_id)
        return stops[stop_id]

    stays = {s.id: s for s in await stays_service.list_stays(ctx.db, ctx.trip.id)}
    stay_changed: set[uuid.UUID] = set()
    if mixes_skeleton(args.ops):
        raise ToolError(MIXED_SKELETON_MESSAGE)
    if needs_stays_first(ctx.trip, days.values(), stays.values(), args):
        raise ToolError(STAYS_FIRST_MESSAGE)
    plans = (
        await plan_stays(ctx.db, ctx.access, [o for o in args.ops if isinstance(o, AddStay)])
        if any(isinstance(o, AddStay) for o in args.ops)
        else []
    )
    appended = sum(p["appended"] for p in plans)
    stay_plan = iter(plans)
    for index, op in enumerate(args.ops):
        item = op.model_dump(mode="json", exclude_none=True)
        match op:
            case SetStayNights():
                current = stays.get(op.stay_id)
                if current is None:
                    raise ToolError("Stay not found in this trip.")
                if op.stay_id in stay_changed:
                    raise ToolError("A stay can be changed once per proposal.")
                if op.nights == current.nights:
                    raise ToolError(f"The stay already has {op.nights} nights.")
                stay_changed.add(op.stay_id)
                place = await ctx.db.get(Place, current.place_id)
                name = place.name if place else "the stay"
                item["label"] = f"Change {name} from {current.nights} to {op.nights} nights"
                # By the live days: nights can lag behind them (sync stores rows one by one).
                shrinks = op.nights < sum(d.stay_id == op.stay_id for d in days.values())
                if shrinks:
                    item["label"] += " (the last days are removed, with stops not moved off them)"
                shown = describe(
                    "set_stay_nights_shrinks" if shrinks else "set_stay_nights",
                    name=name,
                    old=current.nights,
                    new=op.nights,
                )
            case AddStay():
                if stay_place_problem(op, trip_places | stay_places, ctx.known_place_ids):
                    raise ToolError("Place unknown: use a place_id from search_places.")
                place = await ctx.db.scalar(
                    select(Place).where(Place.id == op.place_id, Place.deleted_at.is_(None))
                )
                if place is None or not await places_service.usable_in_trip(
                    ctx.db, ctx.trip.id, op.place_id
                ):
                    raise ToolError("Place unknown: use a place_id from search_places.")
                planned = next(stay_plan)
                item["label"] = f"Add a stay in {place.name} for {op.nights} nights"
                shown = describe("add_stay", name=place.name, nights=op.nights, **planned)
            case AddTransport():
                try:
                    plan = await plan_transport(ctx.db, ctx.access, list(args.ops), index, appended)
                except TransportProblem as problem:
                    raise ToolError(str(problem)) from None
                item.pop("note", None)
                if op.estimated:
                    item["note"] = ESTIMATED_NOTES.get(ctx.locale, ESTIMATED_NOTES["en"])
                zone = plan.from_place.timezone
                item["label"] = (
                    f"{op.mode.capitalize()} {plan.from_place.name} to {plan.to_place.name}, "
                    f"{op.departs_at.replace('T', ' ')} - {op.arrives_at.replace('T', ' ')} "
                    f"(local times, {zone})" + (", estimated times" if op.estimated else "")
                )
                shown = transport_display(op, plan)
            case AddStop():
                target = day(op.day_id)
                if op.place_id not in trip_places and op.place_id not in ctx.known_place_ids:
                    raise ToolError(
                        "Place unknown: use a place_id from search_places or search_nearby."
                    )
                place = await ctx.db.scalar(
                    select(Place).where(Place.id == op.place_id, Place.deleted_at.is_(None))
                )
                if place is None:
                    raise ToolError(
                        "Place unknown: use a place_id from search_places or search_nearby."
                    )
                item["label"] = f"Add {place.name} to day {target.position + 1}"
                shown = describe("add_stop", name=place.name, day=target.position + 1)
            case MoveStop():
                s = stop(op.stop_id)
                target = day(op.day_id) if op.day_id is not None else day(s.day_id)
                item["label"] = f"Move {s.place.name} to day {target.position + 1}"
                shown = describe("move_stop", name=s.place.name, day=target.position + 1)
            case RemoveStop():
                s = stop(op.stop_id)
                item["label"] = f"Remove {s.place.name}"
                shown = describe("remove_stop", name=s.place.name)
            case RenameDay():
                d = day(op.day_id)
                if op.day_id in renamed:
                    raise ToolError("A day can be renamed only once per proposal.")
                renamed.add(op.day_id)
                item["label"] = f"Rename day {d.position + 1} to {op.title}"
                shown = describe("rename_day", day=d.position + 1, title=op.title)
        ops.append(item)
        display.append(shown)

    # Removed day -> (index of the shrink op, the stay's last kept day).
    removed: dict[uuid.UUID, tuple[int, Any]] = {}
    for index, op in enumerate(args.ops):
        if isinstance(op, SetStayNights):
            own = [d for d in days.values() if d.stay_id == op.stay_id]
            for d in own[op.nights :]:
                removed[d.id] = (index, own[op.nights - 1])
    doomed = doomed_days(days.values(), args.ops)
    if targeted := doomed_targets(args.ops, stops, doomed):
        bad = min((days[i] for i in targeted), key=lambda d: d.position)
        raise ToolError(
            f"This proposal removes day {bad.position + 1}, so nothing may be added, renamed, "
            "reordered or moved there. Use a day that stays (the stay's last kept day is day "
            f"{removed[bad.id][1].position + 1}). Stops you leave on removed days are moved "
            "there for you."
        )

    # Every stop of a removed day is on the card: the model's own move or removal, else a move
    # to the stay's last kept day. The params let the card group them under their shrink.
    affected: list[tuple[uuid.UUID, int, uuid.UUID | None]] = []  # stop, from day, target day
    for index, op in enumerate(args.ops):
        if isinstance(op, MoveStop | RemoveStop) and stops[op.stop_id].day_id in removed:
            source = days[stops[op.stop_id].day_id]
            display[index]["params"] |= {
                "from_day": source.position + 1,
                "shrink_op": removed[source.id][0],
            }
            to = (op.day_id or source.id) if isinstance(op, MoveStop) else None
            affected.append((op.stop_id, source.position + 1, to))
    listed: dict[int, list[str]] = {shrink: [] for shrink, _ in removed.values()}
    for source in days.values():
        if source.id not in removed:
            continue
        shrink, target = removed[source.id]
        for s in source.stops:
            listed[shrink].append(str(s.id))
            if s.id in touched:
                continue
            move = MoveStop(op="move_stop", stop_id=s.id, day_id=target.id)
            item = move.model_dump(mode="json", exclude_none=True)
            item["label"] = f"Move {s.place.name} to day {target.position + 1}"
            ops.append(item)
            display.append(
                describe(
                    "move_stop",
                    name=s.place.name,
                    day=target.position + 1,
                    from_day=source.position + 1,
                    shrink_op=shrink,
                )
            )
            affected.append((s.id, source.position + 1, target.id))
    # Also for empty days: a stop added there later makes the card stale.
    for shrink, stop_ids in listed.items():
        display[shrink]["params"]["listed_stops"] = stop_ids
    if len(ops) > MAX_STORED_OPS:
        raise ToolError("Too many stops would move at once. Remove fewer nights per proposal.")

    data: dict[str, Any] = {
        "status": "proposal_created",
        "message": "The proposal is shown to the user as a card. Nothing is changed until "
        "the user confirms; tell them what you propose and ask them to confirm.",
        "ops": len(ops),
    }
    if stay_changed:
        rows, numbers, count = await _resulting_stays(
            ctx, days, list(stays.values()), list(args.ops)
        )
        data["stays"] = rows
        if ctx.trip.start_date is not None:
            end = ctx.trip.start_date + timedelta(days=max(count, 1) - 1)
            data["trip_end_date"] = end.isoformat()
        if affected:
            data["affected_stops"] = [
                {
                    "name": stops[stop_id].place.name,
                    "from_day": source_day,
                    "to_day": numbers[to] if to is not None else None,  # None: removed
                }
                for stop_id, source_day, to in affected
            ]
            data["message"] += " A move the user unticks removes that stop with its day."
    return Output(data, {"summary": args.summary, "ops": ops, "display": display})


class SetStayNightsArgs(Args):
    stay_id: uuid.UUID = Field(description="A stay id from get_trip.")
    nights: Annotated[int, Field(ge=1, le=MAX_STAY_NIGHTS)]
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this change does.")


async def set_stay_nights(ctx: ToolContext, args: SetStayNightsArgs) -> Output:
    return await propose_changes(
        ctx,
        ProposeChangesArgs(
            summary=args.summary,
            ops=[SetStayNights(op="set_stay_nights", stay_id=args.stay_id, nights=args.nights)],
        ),
    )


class ProposeChecklistItemsArgs(Args):
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this adds.")
    items: list[SuggestionItem] = Field(
        min_length=1, max_length=MAX_SUGGESTIONS, description="Packing items to add."
    )


def dedupe_items(
    items: Iterable[SuggestionItem], existing: Iterable[str]
) -> tuple[list[SuggestionItem], list[str]]:
    """Splits `items` into those to add and the titles of those the list already has or that
    repeat inside `items`."""
    seen = {normalize(t) for t in existing}
    out: list[SuggestionItem] = []
    skipped: list[str] = []
    for item in items:
        key = normalize(item.title)
        if key in seen:
            skipped.append(item.title)
        else:
            seen.add(key)
            out.append(item)
    return out, skipped


async def live_titles(db: Any, trip_id: uuid.UUID, user_id: uuid.UUID) -> list[str]:
    """Shared titles plus the caller's own private ones (never other members' private items)."""
    rows = await db.scalars(
        select(ChecklistItem.title).where(
            ChecklistItem.trip_id == trip_id,
            ChecklistItem.deleted_at.is_(None),
            or_(ChecklistItem.private_user_id.is_(None), ChecklistItem.private_user_id == user_id),
        )
    )
    return list(rows)


async def propose_checklist_items(ctx: ToolContext, args: ProposeChecklistItemsArgs) -> Output:
    items, skipped = dedupe_items(
        args.items, await live_titles(ctx.db, ctx.trip.id, ctx.access.user.id)
    )
    if not items:
        raise ToolError(f"All of these items are already on the packing list: {', '.join(skipped)}")
    op = AddChecklistItems(op="add_checklist_items", items=items)
    item = op.model_dump(mode="json", exclude_none=True)
    names = ", ".join(i.title for i in items[:5]) + (", ..." if len(items) > 5 else "")
    item["label"] = f"Add {len(items)} packing item(s): {names}"
    shown = describe(
        "add_checklist_items",
        count=len(items),
        names=names,
        items=[i.model_dump(mode="json", exclude_none=True) for i in items],
    )
    return Output(
        {
            "status": "proposal_created",
            "message": "The proposal is shown to the user as a card. Nothing is added until "
            "the user confirms; tell them what you propose and ask them to confirm.",
            "added": [i.title for i in items],
            "skipped": skipped,
            "trip_context": await automatic_context(
                ctx.db, ctx.trip, await main_place(ctx.db, ctx.trip)
            ),
        },
        {"summary": args.summary, "ops": [item], "display": [shown]},
    )


class SetLodgingArgs(Args):
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this change does.")
    lodging_id: uuid.UUID | None = Field(
        default=None, description="An existing lodging from get_trip to move, change or remove."
    )
    place_id: uuid.UUID | None = Field(
        default=None, description="A place_id from search_accommodation (not with remove)."
    )
    day_ids: LodgingDayIds | None = Field(
        default=None, description="Consecutive day ids that sleep here (not with remove)."
    )
    remove: bool = False


async def set_lodging(ctx: ToolContext, args: SetLodgingArgs) -> Output:
    try:
        op = SetLodging(
            op="set_lodging",
            lodging_id=args.lodging_id,
            place_id=args.place_id,
            day_ids=args.day_ids,
            remove=args.remove,
        )
    except ValidationError as exc:
        raise ToolError(f"Invalid arguments: {exc.errors()[0]['msg']}") from None
    days = {d.id: d for d in await itinerary_service.list_days(ctx.db, ctx.trip.id)}
    lodgings = {x.id: x for x in await lodgings_service.list_lodgings(ctx.db, ctx.trip.id)}
    allowed = {s.place_id for d in days.values() for s in d.stops}
    allowed |= {x.place_id for x in lodgings.values()} | ctx.known_place_ids
    problem = lodging_problem(op, days, lodgings, allowed)
    place = await ctx.db.get(Place, op.place_id) if op.place_id is not None else None
    if problem is None and op.place_id is not None and (place is None or place.deleted_at):
        problem = "Place unknown: use a place_id from search_accommodation."
    if problem is not None:
        raise ToolError(problem)
    item = op.model_dump(mode="json", exclude_none=True)
    item["label"] = lodging_label(op, days, lodgings, place.name if place else None)
    shown = lodging_display(op, days, lodgings, place.name if place else None)
    return Output(
        {
            "status": "proposal_created",
            "message": "The proposal is shown to the user as a card. Nothing is changed until "
            "the user confirms; tell them what you propose and ask them to confirm.",
        },
        {"summary": args.summary, "ops": [item], "display": [shown]},
    )


def describe(code: str, **params: Any) -> dict[str, Any]:
    """Language-neutral op text for the client: a code plus params it renders via i18n. The
    English `label` stays as the fallback for clients/messages without it."""
    return {"code": code, "params": params}


def lodging_display(
    op: SetLodging, days: dict[uuid.UUID, Any], lodgings: dict[uuid.UUID, Any], name: str | None
) -> dict[str, Any]:
    if op.remove:
        place = lodgings[op.lodging_id].place  # type: ignore[index]
        return describe("lodging_remove", name=place.name, place_id=str(place.id))
    numbers = sorted(days[i].position + 1 for i in op.day_ids or [])
    code = "lodging_move" if op.lodging_id is not None else "lodging_add"
    if numbers[0] == numbers[-1]:
        code += "_one"
    return describe(code, name=name, first=numbers[0], last=numbers[-1])


def lodging_label(
    op: SetLodging, days: dict[uuid.UUID, Any], lodgings: dict[uuid.UUID, Any], name: str | None
) -> str:
    if op.remove:
        return f"Remove lodging {lodgings[op.lodging_id].place.name}"  # type: ignore[index]
    numbers = sorted(days[i].position + 1 for i in op.day_ids or [])
    span = f"day {numbers[0]}" if len(numbers) == 1 else f"days {numbers[0]}-{numbers[-1]}"
    verb = "Change lodging to" if op.lodging_id is not None else "Stay at"
    return f"{verb} {name} on {span}"


PROPOSAL_TOOLS = [
    Tool(
        "propose_expense",
        "Propose an expense for the trip budget (category, amount in minor units, currency, "
        "date, optional day, payer and split). Use member user_ids from get_budget_summary. "
        "This saves nothing; the user must confirm first.",
        ProposeExpenseArgs,
        propose_expense,
        "editor",
    ),
    Tool(
        "set_lodging",
        "Propose where the group sleeps: a lodging (hotel, hostel, campsite) on consecutive "
        "days, with a place_id from search_accommodation and day ids from get_trip. Give "
        "lodging_id to move or change an existing lodging, or remove=true with lodging_id to "
        "delete it. This saves nothing; the user must confirm first. Days that already have "
        "another lodging are refused.",
        SetLodgingArgs,
        set_lodging,
        "editor",
    ),
    Tool(
        "propose_changes",
        "Propose edits to the itinerary: add_stop, move_stop, remove_stop, rename_day, "
        "set_stay_nights (a stay id from get_trip and its new nights; put all stay changes and "
        "the related stop moves in one call; stops on days a shorter stay loses are moved to "
        "its last kept day unless you move or remove them yourself, and nothing may target "
        "those days), or "
        "add_stay (place_id from search_places, nights 1-365: a run of nights at one place; "
        "it takes the days without a stay first, then adds days), or add_transport (mode "
        "flight/train/bus/ferry between two stays or the trip origin: from_ref/to_ref are stay "
        "ids from get_trip, 'origin' or 'op:N' for an add_stay earlier in the same proposal; "
        "departs_at and arrives_at are local YYYY-MM-DDTHH:MM in each place's zone; optional "
        "carrier; never a train or flight number; estimated=true when you chose typical times "
        "because the user gave none). add_stay and add_transport ops go in a proposal of "
        "their own; send day-level ops after the user confirmed. This "
        "saves nothing; the user must confirm the proposal first. Use ids from get_trip / "
        "get_day, and place_ids for add_stop from search_places or search_nearby.",
        ProposeChangesArgs,
        propose_changes,
        "editor",
    ),
    Tool(
        "set_stay_nights",
        "Propose a new number of nights for a stay (a run of nights at one place) from get_trip. "
        "Days are added or removed at the end of the stay; stops on removed days are moved to "
        "its last kept day. To change several stays, use one propose_changes call with all the "
        "set_stay_nights operations instead. This saves nothing; the user must confirm first.",
        SetStayNightsArgs,
        set_stay_nights,
        "editor",
    ),
    Tool(
        "propose_checklist_items",
        "Propose items for the shared packing list (title, optional category and quantity). "
        "Titles already on the list or repeated in the call are skipped; the result lists the "
        "added and the skipped titles. This saves nothing; the user must confirm first. Items "
        "are added unchecked and unassigned at the end of the list.",
        ProposeChecklistItemsArgs,
        propose_checklist_items,
        "editor",
    ),
]
