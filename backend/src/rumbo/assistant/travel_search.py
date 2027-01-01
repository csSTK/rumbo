"""Isolated travel search sub-call: one LLM request with the provider's web search, no Rumbo
tools, a validated result schema and a minimal trip context. The chat tool layer calls
`search_travel_options`; nothing here writes to the trip.

Web content and the model's reply are untrusted: every result is validated one by one, only https
URLs the provider cited survive, and every price is an estimate."""

import json
import logging
import re
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.prompts import TRAVEL_SEARCH_SYSTEM_PROMPT, untrusted
from rumbo.bookings import transport_windows as tr
from rumbo.bookings.transport_days import load_days_and_stops, transport_by_day
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import (
    Citation,
    LlmOutputError,
    LlmRefusalError,
    LlmRequest,
    LlmRequestError,
    LlmResponse,
    LlmTruncatedError,
    LlmWebSearchUnsupportedError,
    Message,
    TextPart,
    Usage,
)
from rumbo.planner.prompts import LANGUAGE_NAMES
from rumbo.pois.place_names import place_name
from rumbo.trips.models import Place, Stay, Trip, TripMember

logger = logging.getLogger(__name__)

TravelKind = Literal["flight", "train", "bus", "ferry", "accommodation"]
PriceBasis = Literal["total", "per_night", "per_person"]
MAX_NOTE = 120
TRANSPORT_KINDS = ("flight", "train", "bus", "ferry")
MAX_RESULTS = 6
MAX_SEARCHES = 3
MAX_URL_LENGTH = 2000
MAX_PRICE = Decimal("1000000")
# Hosts of Gemini's grounding redirect links: their title is the real site's domain.
GROUNDING_HOSTS = ("vertexaisearch.cloud.google.com",)

# Error codes of a failed search (the outcome is empty, nothing is raised).
ERR_UNSUPPORTED = "web_search_unsupported"
ERR_REFUSED = "refused"
ERR_TRUNCATED = "truncated"
ERR_MALFORMED = "malformed_reply"


# --- the query (matches TravelQuery in frontend/src/features/assistant/travelLinks.ts) ---------


class TravelPlace(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    lat: float | None = Field(default=None, ge=-90, le=90)
    lon: float | None = Field(default=None, ge=-180, le=180)


class TravelQuery(BaseModel):
    kind: TravelKind
    from_: TravelPlace | None = Field(default=None, alias="from")
    to: TravelPlace | None = None
    place: TravelPlace | None = None
    depart_date: date | None = None
    return_date: date | None = None
    check_in: date | None = None
    check_out: date | None = None
    travellers: int | None = Field(default=None, ge=1, le=30)

    model_config = ConfigDict(populate_by_name=True)

    @model_validator(mode="after")
    def _complete(self) -> TravelQuery:
        if self.kind == "accommodation":
            if self.place is None:
                raise ValueError("accommodation needs a place")
        elif self.from_ is None or self.to is None:
            raise ValueError("transport needs from and to")
        return self


# --- the result schema ------------------------


class RawTravelResult(BaseModel):
    """What the model is asked for: plain types, no constraints, so one bad entry never fails the
    whole reply; `TravelResult` validates each entry."""

    kind: str
    title: str
    provider: str | None = None
    depart_at: str | None = None
    arrive_at: str | None = None
    check_in: str | None = None
    check_out: str | None = None
    price: float | None = None
    currency: str | None = None
    price_basis: str | None = None
    note: str | None = None
    url: str


class RawTravelResults(BaseModel):
    results: list[RawTravelResult] = Field(default_factory=list)


_LOCAL_DATETIME = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$")


class TravelResult(BaseModel):
    """One validated option. `price_is_estimate` is always true: prices come from web pages."""

    kind: TravelKind
    title: str = Field(min_length=1, max_length=200)
    provider: str | None = Field(default=None, max_length=100)
    depart_at: str | None = Field(default=None, max_length=16)  # local YYYY-MM-DDTHH:MM
    arrive_at: str | None = Field(default=None, max_length=16)
    check_in: date | None = None
    check_out: date | None = None
    price: Decimal | None = Field(default=None, ge=0, le=MAX_PRICE, decimal_places=2)
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    price_basis: PriceBasis | None = None  # what the price covers, as the page states it
    note: str | None = Field(default=None, max_length=MAX_NOTE)  # one distinguishing fact
    price_is_estimate: Literal[True] = True
    url: str = Field(min_length=1, max_length=MAX_URL_LENGTH)

    @model_validator(mode="before")
    @classmethod
    def _normalise(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        data = dict(data)
        data.pop("price_is_estimate", None)  # always true, never taken from the model
        for key in ("depart_at", "arrive_at"):
            value = data.get(key)
            if value in (None, ""):
                data[key] = None
            elif isinstance(value, str) and _LOCAL_DATETIME.match(value.strip()):
                data[key] = datetime.fromisoformat(value.strip()).strftime("%Y-%m-%dT%H:%M")
            else:
                raise ValueError(f"{key} is not a local datetime")
        for key in (
            "provider",
            "check_in",
            "check_out",
            "price",
            "currency",
            "price_basis",
            "note",
        ):
            if data.get(key) == "":
                data[key] = None
        if isinstance(data.get("currency"), str):
            data["currency"] = data["currency"].strip().upper()
        if isinstance(data.get("price"), float):
            data["price"] = Decimal(str(round(data["price"], 2)))
        return data

    @model_validator(mode="after")
    def _consistent(self) -> TravelResult:
        if (self.price is None) != (self.currency is None):
            raise ValueError("price and currency go together")
        if self.check_in and self.check_out and self.check_out < self.check_in:
            raise ValueError("check_out before check_in")
        if self.depart_at and self.arrive_at and self.arrive_at < self.depart_at:
            raise ValueError("arrival before departure")
        return self


@dataclass
class TravelSearchOutcome:
    """Result of one search. `error` is a code when nothing usable came back; `results` is then
    empty. `dropped` counts entries rejected by validation (for logs and tests, not the user)."""

    results: list[TravelResult] = field(default_factory=list)
    citations: list[Citation] = field(default_factory=list)
    error: str | None = None
    dropped: int = 0
    usage: Usage = field(default_factory=Usage)
    # Provider searches this call counts against the turn budget (at least 1, an assumption when
    # a failed attempt reported nothing).
    searches: int = 1
    # LlmResponse.web_search_filter_applied of the call (a filter was sent; not a provider
    # confirmation, so results are checked against the site here regardless).
    filter_applied: bool = False


# --- trip context ------------------------


@dataclass(frozen=True)
class StayInfo:
    place: str
    nights: int
    first_date: date | None
    last_date: date | None


@dataclass(frozen=True)
class TransferGap:
    from_place: str
    to_place: str
    on: date | None


@dataclass
class TravelContext:
    """The minimal trip facts a travel search may see: places, dates, how many travel, the origin
    and open gaps. Never member names, notes, bookings, prices or confirmation codes."""

    style: str
    start_date: date | None = None
    end_date: date | None = None
    travellers: int = 1
    origin: str | None = None
    stays: list[StayInfo] = field(default_factory=list)
    nights_without_lodging: list[date | int] = field(default_factory=list)  # date, else day no.
    transfers_without_transport: list[TransferGap] = field(default_factory=list)


def _day_date(trip: Trip, position: int) -> date | None:
    return trip.start_date + timedelta(days=position) if trip.start_date else None


_POSTCODE_RE = re.compile(
    r"^\d{4,6}(?:\s+[A-Z]{2})?\s+(?P<city>[^\W\d_][^\W\d_ .'-]*(?:[ '-][^\W\d_]+)*)$"
)
_STREET_WORDS = frozenset(
    "street st road rd avenue ave lane ln drive dr way boulevard blvd square sq court ct "
    "strasse straße str platz weg allee gasse ring damm ufer chaussee "
    "calle avenida carrer paseo plaza rue chemin place via viale piazza corso strada "
    "rua travessa largo straat laan plein gade vej gata parkway pkwy highway hwy".split()
)
_SETTLEMENT_CATEGORIES = frozenset(
    "city town village hamlet locality municipality municipal_district suburb neighbourhood "
    "borough quarter district place joint_municipality joint_submunicipality".split()
)
_STREET_PREFIXES = frozenset("unter am an auf zum zur im in der den".split())


def _is_streetish(text: str) -> bool:
    words = [w.strip(".,").lower() for w in text.split()]
    if len(words) > 1 and words[0] in _STREET_PREFIXES:
        return True
    return any(w in _STREET_WORDS or w.endswith(("strasse", "straße", "straat")) for w in words)


def origin_locality(place: Place | None) -> str | None:
    """The city/town of the trip origin, never a street, building or house number.

    An area place (geocoder bbox and a settlement category) is a city unless its name looks like
    a street.
    Otherwise the locality is read from the stored address, only in an unambiguous shape both
    geocoders produce: a "<postcode> <City>" segment (Photon "Street 5, 10115 Berlin"; MapTiler
    "Hotel, Street 5, 10115 Berlin, Germany"). Anything else returns None and the origin is left
    out of the context."""
    if place is None:
        return None
    name = place.name.strip()
    # The origin picker offers any place and MapTiler gives streets, POIs, landmarks and countries
    # a bbox too: only a settlement category makes the name a locality.
    if (
        place.bbox is not None
        and (place.category or "").lower() in _SETTLEMENT_CATEGORIES
        and name
        and not any(c.isdigit() for c in name)
        and not _is_streetish(name)
    ):
        return name[:100]
    if not place.address:
        return None
    for part in (p.strip() for p in place.address.split(",")):
        m = _POSTCODE_RE.match(part)
        if m and not _is_streetish(m["city"]):
            return m["city"][:100]
    return None


async def build_travel_context(db: AsyncSession, trip_id: uuid.UUID) -> TravelContext:
    """Collect the sub-call context of a trip (the caller has already checked access).

    Gaps use the backend's own transport windows (`bookings.transport_days`); there is no backend
    readiness module, so a night without a bed is a non-final day with no lodging, no sleep stop
    and no overnight transport, and a transfer is a change of stay place without any transport
    booked on the last day of the old or the first day of the new stay."""
    trip = await db.get(Trip, trip_id)
    if trip is None or trip.deleted_at is not None:
        raise LookupError("trip not found")
    days, rows = await load_days_and_stops(db, trip)
    windows = await transport_by_day(db, trip, days, rows)
    covered = tr.overnight_positions(windows)
    sleeps = {s.day_id for s, _ in rows if s.kind == "sleep"}

    stays = (
        await db.scalars(
            select(Stay)
            .where(Stay.trip_id == trip_id, Stay.deleted_at.is_(None))
            .order_by(Stay.position)
        )
    ).all()
    place_ids = {s.place_id for s in stays}
    for pid in (trip.origin_place_id,):
        if pid:
            place_ids.add(pid)
    places = (
        {p.id: p for p in (await db.scalars(select(Place).where(Place.id.in_(place_ids)))).all()}
        if place_ids
        else {}
    )
    members = await db.scalar(
        select(func.count()).select_from(TripMember).where(TripMember.trip_id == trip_id)
    )

    ctx = TravelContext(
        style=trip.travel_style,
        start_date=trip.start_date,
        end_date=trip.end_date,
        travellers=max(int(members or 1), 1),
        origin=origin_locality(places.get(trip.origin_place_id)) if trip.origin_place_id else None,
    )
    by_stay: dict[uuid.UUID, list[int]] = {}
    for d in days:
        if d.stay_id:
            by_stay.setdefault(d.stay_id, []).append(d.position)
    for s in stays:
        p = places.get(s.place_id)
        if p is None:
            continue
        pos = by_stay.get(s.id, [])
        ctx.stays.append(
            StayInfo(
                place=place_name(p),
                nights=s.nights,
                first_date=_day_date(trip, min(pos)) if pos else None,
                last_date=_day_date(trip, max(pos)) if pos else None,
            )
        )
    last_position = days[-1].position if days else -1
    for d in days:
        if d.position == last_position:
            continue  # nobody sleeps after the last day
        if d.lodging_id or d.overnight_stop_id or d.id in sleeps or d.position in covered:
            continue
        ctx.nights_without_lodging.append(_day_date(trip, d.position) or d.position + 1)
    prev: Stay | None = None
    for s in stays:
        if prev is not None and prev.place_id != s.place_id:
            old, new = places.get(prev.place_id), places.get(s.place_id)
            old_days, new_days = by_stay.get(prev.id, []), by_stay.get(s.id, [])
            if old and new and old_days and new_days:
                edge = (max(old_days), min(new_days))
                if not any(windows.get(p) for p in edge):
                    ctx.transfers_without_transport.append(
                        TransferGap(old.name, new.name, _day_date(trip, edge[1]))
                    )
        prev = s
    return ctx


def render_context(ctx: TravelContext) -> str:
    """The context as text for the sub-call; every place name is delimited as untrusted."""
    lines = [f"Travel style: {ctx.style}", f"Travellers: {ctx.travellers}"]
    if ctx.start_date or ctx.end_date:
        lines.append(f"Trip dates: {ctx.start_date or '?'} to {ctx.end_date or '?'}")
    if ctx.origin:
        lines.append(f"Trip origin (start and end): {untrusted(ctx.origin)}")
    for s in ctx.stays:
        span = f", {s.first_date} to {s.last_date}" if s.first_date and s.last_date else ""
        lines.append(f"Stay: {untrusted(s.place)}, {s.nights} nights{span}")
    if ctx.nights_without_lodging:
        nights = ", ".join(
            str(n) if isinstance(n, date) else f"day {n}" for n in ctx.nights_without_lodging
        )
        lines.append(f"Nights without lodging: {nights}")
    for g in ctx.transfers_without_transport:
        lines.append(
            f"Transfer without transport: {untrusted(g.from_place)} to "
            f"{untrusted(g.to_place)}" + (f" on {g.on}" if g.on else "")
        )
    return "\n".join(lines)


# --- the sub-call ------------------------


def _place_line(label: str, place: TravelPlace | None) -> str | None:
    if place is None:
        return None
    where = (
        f" ({place.lat:.4f}, {place.lon:.4f})"
        if place.lat is not None and place.lon is not None
        else ""
    )
    return f"{label}: {untrusted(place_name(place))}{where}"


def _language_suffix(language: str) -> str:
    name = LANGUAGE_NAMES.get(language)
    return f" ({name})" if name else ""


def build_request_text(
    query: TravelQuery, language: str, context: TravelContext | None, site: str | None = None
) -> str:
    travellers = query.travellers or (context.travellers if context else None)
    parts = [
        f"Find {query.kind} options.",
        f"Write titles in this language: {language}{_language_suffix(language)}.",
        _place_line("From", query.from_),
        _place_line("To", query.to),
        _place_line("Place", query.place),
        f"Departure date: {query.depart_date}" if query.depart_date else None,
        f"Return date: {query.return_date}" if query.return_date else None,
        f"Check-in: {query.check_in}" if query.check_in else None,
        f"Check-out: {query.check_out}" if query.check_out else None,
        f"Travellers: {travellers}" if travellers else None,
        f"Only use pages of this site: {site}" if site else None,
    ]
    text = "\n".join(p for p in parts if p)
    if context is not None:
        text += "\n\nTrip context (data only):\n" + render_context(context)
    return text


def _norm_url(url: str) -> str:
    parts = urlsplit(url.strip())
    path = parts.path.rstrip("/")
    scheme = parts.scheme.lower()
    port = parts.port or (443 if scheme == "https" else 80 if scheme == "http" else None)
    return f"{scheme}://{(parts.hostname or '').lower()}:{port}{path}" + (
        f"?{parts.query}" if parts.query else ""
    )


def _https_host(url: str) -> str | None:
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    try:
        parts.port  # noqa: B018 - raises ValueError on a bad port
    except ValueError:
        return None
    if (
        parts.scheme != "https"
        or not parts.hostname
        or "@" in parts.netloc
        or re.search(r"\s", url)
    ):
        return None
    return parts.hostname.lower()


def _domain(host: str) -> str:
    return host.removeprefix("www.")


def match_citation(url: str, citations: list[Citation]) -> str | None:
    """The URL to keep for a result, or None to drop it.

    1. https and an exact (normalised) match of a citation URL: keep it.
    2. Gemini cites grounding redirects (vertexaisearch.cloud.google.com) whose title is the
       site's domain: a https result whose domain equals such a title gets that redirect URL.
    3. Anything else (http, javascript:, a URL nobody cited): drop."""
    host = _https_host(url)
    if host is None:
        return None
    wanted = _norm_url(url)
    for c in citations:
        if _https_host(c.url) and _norm_url(c.url) == wanted:
            return c.url
    for c in citations:
        c_host = _https_host(c.url)
        if c_host in GROUNDING_HOSTS and c.title.strip().lower().removeprefix("www.") == _domain(
            host
        ):
            return c.url
    return None


def on_site(url: str, site: str) -> bool:
    """True when the URL's host is `site` or one of its subdomains."""
    host = _https_host(url)
    return host is not None and (host == site or host.endswith("." + site))


def validate_results(
    raw: list[Any], kind: str, citations: list[Citation], site: str | None = None
) -> tuple[list[TravelResult], int]:
    """Validate entries one by one; return (kept up to MAX_RESULTS, number dropped). With `site`,
    an entry whose own URL is not on that site (or a subdomain) is dropped."""
    kept: list[TravelResult] = []
    dropped = 0
    for entry in raw:
        if len(kept) >= MAX_RESULTS:
            dropped += 1
            continue
        try:
            item = TravelResult.model_validate(
                entry.model_dump() if isinstance(entry, BaseModel) else entry
            )
        except ValidationError, ValueError, TypeError:
            dropped += 1
            continue
        if (item.kind == "accommodation") != (kind == "accommodation"):
            dropped += 1
            continue
        if site is not None and not on_site(item.url, site):
            dropped += 1
            continue
        url = match_citation(item.url, citations)
        if url is None:
            dropped += 1
            continue
        kept.append(item.model_copy(update={"url": url}))
    return kept, dropped


def _parse_text(response: LlmResponse) -> list[Any] | None:
    text = "".join(p.text for p in response.content if isinstance(p, TextPart)).strip()
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(text[start : end + 1])
    except ValueError:
        return None
    results = data.get("results") if isinstance(data, dict) else None
    return results if isinstance(results, list) else None


def _entries(response: LlmResponse) -> list[Any] | None:
    if isinstance(response.parsed, RawTravelResults):
        return list(response.parsed.results)
    return _parse_text(response)


async def search_travel_options(
    client: LlmClient,
    query: TravelQuery,
    *,
    language: str = "en",
    context: TravelContext | None = None,
    max_searches: int = MAX_SEARCHES,
    site: str | None = None,
) -> TravelSearchOutcome:
    """Run the web-search sub-call and return validated options.

    One request with `web_search=True`, no tools and `response_schema=RawTravelResults`; if the
    provider cannot combine search with structured output (`LlmRequestError`/`LlmOutputError`),
    one retry asks for the same JSON as text and parses it here. Refusals, truncation, an
    unsupported client and unparsable replies return an empty outcome with an error code. Auth,
    rate-limit and connection errors propagate for the caller's usual handling.

    `max_searches` is the provider-search budget left (at least 1): it caps the request, and a
    rejected first attempt (`LlmRequestError`) counts as none and an unusable one
    (`LlmOutputError`) as one search, so the text retry runs only while budget remains.
    `site` (a validated bare hostname) limits the provider search where it can and always drops
    results from other hosts; a filtered search without matching citations is empty, never
    retried unfiltered."""
    max_searches = max(1, max_searches)
    request = LlmRequest(
        system=TRAVEL_SEARCH_SYSTEM_PROMPT,
        messages=[Message(role="user", content=build_request_text(query, language, context, site))],
        web_search=True,
        web_search_max_uses=max_searches,
        web_search_allowed_domains=[site] if site else None,
        response_schema=RawTravelResults,
        max_tokens=3000,
    )
    spent = 0  # searches assumed used by a failed first attempt
    try:
        try:
            response = await client.complete(request)
        except (LlmRequestError, LlmOutputError) as exc:
            # A rejected request (LlmRequestError, e.g. a Gemini model refusing search together
            # with a response schema) never searched or billed: the text retry keeps the whole
            # budget. Unusable output (LlmOutputError) means the search ran: it is spent.
            spent = 0 if isinstance(exc, LlmRequestError) else 1
            if max_searches - spent < 1:
                return TravelSearchOutcome(error=ERR_MALFORMED, searches=spent)
            logger.info("travel search: structured output failed, retrying as text")
            response = await client.complete(
                request.model_copy(
                    update={"response_schema": None, "web_search_max_uses": max_searches - spent}
                )
            )
    except LlmWebSearchUnsupportedError:
        return TravelSearchOutcome(error=ERR_UNSUPPORTED)
    except LlmRefusalError:
        # The errors carry no count and the provider may have billed searches before refusing or
        # truncating: assume the whole reservation is spent, like the other failures.
        return TravelSearchOutcome(error=ERR_REFUSED, searches=max_searches)
    except LlmTruncatedError:
        return TravelSearchOutcome(error=ERR_TRUNCATED, searches=max_searches)
    except LlmRequestError, LlmOutputError:
        return TravelSearchOutcome(error=ERR_MALFORMED, searches=max_searches)

    outcome = TravelSearchOutcome(
        citations=list(response.citations),
        usage=response.usage,
        searches=max(1, spent + response.usage.web_searches),
        filter_applied=response.web_search_filter_applied,
    )
    entries = _entries(response)
    if entries is None:
        outcome.error = ERR_MALFORMED
        return outcome
    outcome.results, outcome.dropped = validate_results(
        entries, query.kind, response.citations, site
    )
    return outcome
