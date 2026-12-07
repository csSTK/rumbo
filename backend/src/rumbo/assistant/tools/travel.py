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

from pydantic import ValidationError, model_validator

from rumbo.assistant import travel_search as ts
from rumbo.assistant.models import ChatMessage
from rumbo.assistant.schemas import TravelResultOut, TravelSearchOut
from rumbo.assistant.tools.base import Output, Tool, ToolContext

logger = logging.getLogger(__name__)

TOOL_NAME = "search_travel"
MAX_WEB_SEARCHES = 2  # billed provider searches per chat turn (all sub-calls together)
ERR_SEARCH_FAILED = "search_failed"
ERR_SEARCH_LIMIT = "search_limit"
LANGUAGES = ("en", "de")  # the only values that reach the sub-call prompt
MAX_PAST_DAYS = 1
MAX_AHEAD_DAYS = 3 * 365
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f  ]+")


class SearchTravelArgs(ts.TravelQuery):
    """The model's input: a `TravelQuery` with dates within reason."""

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
    query = ts.TravelQuery.model_validate(args.model_dump(by_alias=True))
    client = ctx.search_client
    if client is None or not client.supports_web_search:
        out = _out(query, mode="links", reason="unsupported")
    elif not ctx.web_search_enabled:
        out = _out(query, mode="links", reason="disabled")
    elif ctx.web_searches_used >= MAX_WEB_SEARCHES:
        out = _out(query, mode="links", error=ERR_SEARCH_LIMIT)
    else:
        context = await ts.build_travel_context(ctx.db, ctx.trip.id)  # access: ctx.access
        language = ctx.locale if ctx.locale in LANGUAGES else "en"
        outcome = await ts.search_travel_options(
            client,
            query,
            language=language,
            context=context,
            max_searches=MAX_WEB_SEARCHES - ctx.web_searches_used,
        )
        ctx.web_searches_used += outcome.searches
        if outcome.error is not None:
            logger.info("chat travel search failed: %s", outcome.error)
            out = _out(query, mode="links", error=ERR_SEARCH_FAILED)
        else:
            kept = [r for r in (_result_out(i) for i in outcome.results) if r is not None]
            out = _out(query, mode="web", results=kept)
    data = out.model_dump(mode="json", by_alias=True)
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
        "either way the app shows booking links under your reply. You cannot book or add "
        "anything: tell the user to open an option and book it themselves.",
        SearchTravelArgs,
        search_travel,
        "viewer",
    ),
]
