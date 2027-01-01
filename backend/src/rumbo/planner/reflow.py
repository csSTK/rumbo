"""'Fix this day': a reflow planner run for ONE day (docs/AI_FLOW.md).

Same fixed pipeline as the draft (`draft.run_draft`: LLM, resolve, legs, checks, one repair
round), limited to one day. The request-time snapshot of the day goes into the prompt and its
versions into the stored proposal (`ReflowProposal`), so `apply` can refuse a day that changed
since the run started. Stops the model keeps (`keep` = index in the snapshot) reuse their
existing place and are not geocoded; new stops are resolved like in a draft.
"""

import uuid
from datetime import timedelta
from typing import Annotated, Any

from fastapi import HTTPException, status
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.deps import AiAccess
from rumbo.config import Settings
from rumbo.integrations.geocoding import Geocoder
from rumbo.integrations.routing import Router
from rumbo.planner import service
from rumbo.planner.draft import DraftJob, Resolved, day_transport_prompt, trip_snapshot
from rumbo.planner.draft_schemas import LlmDraft, LlmDraftDay, LlmDraftStop
from rumbo.planner.prompts import REFLOW_SYSTEM_PROMPT, reflow_turn
from rumbo.pois.place_names import place_name
from rumbo.trips.absences import absent_names_by_day
from rumbo.trips.models import Day, Place, Stop, Trip


class LlmReflowStop(LlmDraftStop):
    keep: int | None = None  # index of an existing stop of the day; None = new stop


class LlmReflowDay(LlmDraftDay):
    stops: Annotated[list[LlmReflowStop], Field(max_length=100)]  # type: ignore[assignment]


class LlmReflow(LlmDraft):
    """What the model returns: exactly one day."""

    days: Annotated[list[LlmReflowDay], Field(min_length=1, max_length=1)]  # type: ignore[assignment]


def day_not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")


async def snapshot_job(
    db: AsyncSession,
    trip: Trip,
    day_id: uuid.UUID,
    *,
    request: str,
    access: AiAccess,
    settings: Settings,
    geocoder: Geocoder,
    router: Router,
    locale: str = "en",
) -> DraftJob:
    """Snapshot the day (404 if it is not a live day of the trip) into a pipeline job. The
    caller sets `run_id` (`dataclasses.replace`) once the run row exists."""
    day = await db.scalar(
        select(Day)
        .where(Day.id == day_id, Day.trip_id == trip.id, Day.deleted_at.is_(None))
        .execution_options(populate_existing=True)
    )
    if day is None:
        raise day_not_found()
    rows = (
        await db.execute(
            select(Stop, Place)
            .join(Place, Place.id == Stop.place_id)
            .where(Stop.day_id == day.id, Stop.deleted_at.is_(None))
            .order_by(Stop.position)
            .execution_options(populate_existing=True)
        )
    ).all()
    date_ = trip.start_date + timedelta(days=day.position) if trip.start_date else None
    index_of = {stop.id: i for i, (stop, _) in enumerate(rows)}
    issues = [
        {
            "severity": i.severity,
            "code": i.code,
            "stop_index": index_of.get(i.stop_id) if i.stop_id else None,
            "message": i.message,
        }
        for i in await service.check_trip(db, trip)
        if i.day_id == day.id
    ]
    day_data: dict[str, Any] = {
        "title": day.title,
        "stops": [
            {
                "index": i,
                "name": place_name(place),
                "address": place.address,
                "kind": stop.kind,
                "planned_arrival": stop.planned_arrival,
                "planned_departure": stop.planned_departure,
                "duration_minutes": stop.duration_minutes,
                "notes": stop.notes,
                **(
                    {"confirmed_open": True}
                    if date_ is not None and stop.hours_confirmed_for == date_
                    else {}
                ),
            }
            for i, (stop, place) in enumerate(rows)
        ],
    }
    absent = (await absent_names_by_day(db, trip.id, [day.id])).get(day.id)
    if absent:
        day_data["absent_members"] = absent
    snapshot = await trip_snapshot(db, trip, locale)
    if windows := (snapshot.windows or {}).get(day.position):
        day_data["transport"] = day_transport_prompt(windows)
    pinned = {
        i: Resolved(
            place_id=place.id,
            location=(place.location[0], place.location[1]),
            country_code=place.country_code,
            opening_hours=place.opening_hours,
            price_hint_minor=place.price_hint_minor,
            price_hint_currency=place.price_hint_currency,
            planned_arrival=stop.planned_arrival,
            stop_id=stop.id,
            timezone=place.timezone,
            hours_confirmed_for=stop.hours_confirmed_for,
        )
        for i, (stop, place) in enumerate(rows)
    }
    return DraftJob(
        run_id=uuid.UUID(int=0),  # placeholder until the run row exists
        access=access,
        trip=snapshot,
        prompt=request,
        settings=settings,
        geocoder=geocoder,
        router=router,
        feature="reflow",
        system=REFLOW_SYSTEM_PROMPT,
        locale=locale,
        schema=LlmReflow,
        first_turn=reflow_turn(snapshot.for_prompt(), day_data, issues, request),
        pinned=pinned,
        day_position=day.position,
        proposal_extra={
            "day_id": str(day.id),
            "day_version": day.version,
            "base_stops": [{"id": str(s.id), "version": s.version} for s, _ in rows],
        },
    )
