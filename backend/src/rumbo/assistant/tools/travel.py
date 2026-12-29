"""search_travel: look up flights, trains, buses, ferries or accommodation for the trip.

Read-only. With the user's web search switch on and a client that can search, one isolated
sub-call (`travel_search.search_travel_options`) returns validated options; otherwise (the
default) the tool makes no call and the app shows booking links built from the query. Results are
web content: only validated fields go back to the model (inside `tool_data()` like every tool
result) and nothing here reaches proposals, bookings, lodgings or stops."""

import logging
import re
from datetime import date, timedelta
from typing import Any

from pydantic import ValidationError, field_validator, model_validator

from rumbo.assistant import travel_search as ts
from rumbo.assistant.models import ChatMessage
from rumbo.assistant.prompts import MAX_WEB_SEARCHES
from rumbo.assistant.schemas import TravelResultOut, TravelSearchOut
from rumbo.assistant.tools.base import Output, Tool, ToolContext
from rumbo.common.locales import SUPPORTED_LOCALES

logger = logging.getLogger(__name__)

TOOL_NAME = "search_travel"
ERR_SEARCH_FAILED = "search_failed"
ERR_SEARCH_LIMIT = "search_limit"
CALL_SEARCHES = 1  # provider searches one search_travel call may spend
LANGUAGES = SUPPORTED_LOCALES  # the only values that reach the sub-call prompt
MAX_PAST_DAYS = 1
MAX_AHEAD_DAYS = 3 * 365
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f  ]+")


_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def _valid_site(site: str) -> str:
    """A plain public hostname: lowercase, dotted, no scheme, port, path, userinfo, IP or
    localhost (it only narrows a web search, but stays strict)."""
    labels = site.split(".")
    if (
        len(site) > 253
        or len(labels) < 2
        or not site.isascii()
        or not all(_LABEL.fullmatch(label) for label in labels)
        or not re.fullmatch(r"[a-z]{2,}", labels[-1])
        or site == "localhost"
        or labels[-1] == "localhost"
    ):
        raise ValueError("site must be a plain public hostname such as booking.com")
    return site


class SearchTravelArgs(ts.TravelQuery):
    """The model's input: a `TravelQuery` with dates within reason and an optional `site`."""

    site: str | None = None

    @field_validator("site")
    @classmethod
    def _site(cls, value: str | None) -> str | None:
        return None if value is None else _valid_site(value)

    @model_validator(mode="after")
    def _dates(self) -> SearchTravelArgs:
        today = date.today()
        first, last = today - timedelta(days=MAX_PAST_DAYS), today + timedelta(days=MAX_AHEAD_DAYS)
        for d in (self.depart_date, self.return_date, self.check_in, self.check_out):
            if d is not None and not first <= d <= last:
                raise ValueError("dates must be between yesterday and three years ahead")
        if self.depart_date and self.return_date and self.return_date < self.depart_date:
            raise ValueError("return_date is before depart_date")
        if self.check_in and self.check_out and self.check_out <= self.check_in:
            raise ValueError("check_out must be after check_in")
        return self


def clean(text: str | None) -> str | None:
    """Web text is data: control characters (newlines included) become spaces."""
    if text is None:
        return None
    return _CONTROL.sub(" ", text).strip() or None


def _result_out(item: ts.TravelResult) -> TravelResultOut | None:
    title = clean(item.title)
    if title is None:
        return None
    return TravelResultOut(
        kind=item.kind,
        title=title,
        provider=clean(item.provider),
        depart_at=item.depart_at,
        arrive_at=item.arrive_at,
        check_in=item.check_in,
        check_out=item.check_out,
        price=float(item.price) if item.price is not None else None,
        currency=item.currency,
        price_basis=item.price_basis,
        note=clean(item.note),
        url=item.url,
    )


def _out(
    query: ts.TravelQuery,
    *,
    mode: str,
    reason: str | None = None,
    error: str | None = None,
    results: list[TravelResultOut] | None = None,
) -> TravelSearchOut:
    return TravelSearchOut.model_validate(
        {"query": query, "mode": mode, "reason": reason, "error": error, "results": results or []}
    )


async def search_travel(ctx: ToolContext, args: SearchTravelArgs) -> Output:
    query = ts.TravelQuery.model_validate(args.model_dump(by_alias=True, exclude={"site"}))
    site = args.site
    client = ctx.search_client
    filter_applied: bool | None = None
    if client is None or not client.supports_web_search:
        out = _out(query, mode="links", reason="unsupported")
    elif not ctx.web_search_enabled:
        out = _out(query, mode="links", reason="disabled")
    elif ctx.web_searches_used >= MAX_WEB_SEARCHES:
        out = _out(query, mode="links", error=ERR_SEARCH_LIMIT)
    else:
        # One call may spend one provider search (one place or route), so two places fit a message.
        budget = min(CALL_SEARCHES, MAX_WEB_SEARCHES - ctx.web_searches_used)
        # Reserve it before any await: a concurrent call sees it taken.
        ctx.web_searches_used += budget
        try:
            context = await ts.build_travel_context(ctx.db, ctx.trip.id)  # access: ctx.access
        except BaseException:
            ctx.web_searches_used -= budget  # nothing was sent to the provider: refund it
            raise
        language = ctx.locale if ctx.locale in LANGUAGES else "en"
        # From here the provider may bill even when the call raises or is cancelled, so the full
        # reservation stays charged on an exception.
        outcome = await ts.search_travel_options(
            client,
            query,
            language=language,
            context=context,
            max_searches=budget,
            site=site,
        )
        ctx.web_searches_used += max(1, min(outcome.searches, budget)) - budget
        if outcome.error is not None:
            logger.info("chat travel search failed: %s", outcome.error)
            out = _out(query, mode="links", error=ERR_SEARCH_FAILED)
        else:
            kept = [r for r in (_result_out(i) for i in outcome.results) if r is not None]
            filter_applied = outcome.filter_applied
            out = _out(query, mode="web", results=kept)
    if site is not None:
        out.site = site
        out.site_filter_applied = filter_applied
    data = out.model_dump(mode="json", by_alias=True)
    if site is None:
        del data["site"], data["site_filter_applied"]
    elif filter_applied is None:  # no sub-call ran: no claim either way
        del data["site_filter_applied"]
    data["searches_left"] = max(0, MAX_WEB_SEARCHES - ctx.web_searches_used)
    if out.error == ERR_SEARCH_LIMIT:
        data["note"] = "Search limit for this message reached; the app shows links instead."
    return Output(data)


def travel_results_by_message(messages: list[ChatMessage]) -> dict[Any, list[TravelSearchOut]]:
    """Per final assistant reply (no tool call): the `search_travel` results of its turn, in
    call order, read from the stored tool results (nothing is searched again)."""
    from rumbo.assistant.places import _result_data  # noqa: PLC0415

    out: dict[Any, list[TravelSearchOut]] = {}
    names: dict[str, str] = {}
    turn: list[TravelSearchOut] = []
    for m in messages:
        if m.role == "user":
            names, turn = {}, []
        elif m.role == "tool":
            for block in m.content:
                if block.get("type") != "tool_result" or block.get("is_error"):
                    continue
                if names.get(str(block.get("tool_use_id"))) != TOOL_NAME:
                    continue
                data = _result_data(block.get("content"))
                try:
                    turn.append(TravelSearchOut.model_validate(data))
                except ValidationError:
                    logger.warning("Dropped an unreadable stored travel result")
        else:
            uses = [b for b in m.content if b.get("type") == "tool_use"]
            for b in uses:
                names[str(b.get("id"))] = str(b.get("name"))
            if not uses and turn:
                out[m.id] = list(turn)
    return out


TRAVEL_TOOLS = [
    Tool(
        TOOL_NAME,
        "Look up flights, trains, buses, ferries or accommodation for the traveller. Give the "
        "kind, from and to (or place for accommodation), dates and travellers; use real place "
        "names from the trip. Returns options found on the web (prices are estimates) or none; "
        "either way the app shows booking links under your reply. You cannot book anything and "
        "never add a search result to the trip yourself: tell the user to open an option and "
        "book it themselves. "
        f"At most {MAX_WEB_SEARCHES} searches per message; every result says searches_left, and "
        "at 0 do not call it again. If the user names a booking site, pass it as site (a bare "
        "domain such as trip.com); site_filter_applied false means the provider could not limit "
        "the search to it (absent: no search ran). One call is one search for one place or "
        "route.",
        SearchTravelArgs,
        search_travel,
        "viewer",
    ),
]
