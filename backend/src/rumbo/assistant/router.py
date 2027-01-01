import uuid
from collections.abc import AsyncIterator
from typing import Annotated

import anyio
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import StreamingResponse
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.deps import AiAccess, require_ai
from rumbo.ai_settings.metered import metered_client
from rumbo.ai_settings.models import UserAiSettings
from rumbo.assistant import apply, chat, places, preview, service
from rumbo.assistant.models import ChatSession
from rumbo.assistant.schemas import (
    AddPlaceIn,
    ChatMessageIn,
    ChatMessageOut,
    ChatSessionCreate,
    ChatSessionOut,
    ChatSessionRename,
    ConfirmIn,
    ConfirmOut,
    PreviewOut,
)
from rumbo.assistant.tools.base import LodgingSearch, NearbySearch, ToolError
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.geocoding import (
    Geocoder,
    PhotonAccommodationSearch,
    get_accommodation_search,
    get_geocoder,
)
from rumbo.integrations.pois import PoiSource, get_poi_source
from rumbo.integrations.pois.overpass import OverpassClient
from rumbo.integrations.routing import Router, get_router
from rumbo.integrations.weather import WeatherSource, get_weather_source
from rumbo.pois.accommodation import new_cache as new_accommodation_cache
from rumbo.pois.http import poi_cache

# The POI limiter and charge-once wrapper of the places routes, so chat and Explore share both.
from rumbo.pois.router import _ChargedSource, _limiter
from rumbo.trips.access import get_trip_access

router = APIRouter(tags=["assistant"])


def _session_out(session: ChatSession) -> ChatSessionOut:
    return ChatSessionOut.model_validate(session).model_copy(
        update={"turn_running": service.turn_running(session)}
    )


Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]


@router.get("/trips/{trip_id}/chat-sessions")
async def list_sessions(trip_id: uuid.UUID, user: CurrentUser, db: Db) -> list[ChatSessionOut]:
    sessions = await service.list_sessions(db, user, trip_id)
    return [_session_out(s) for s in sessions]


@router.post("/trips/{trip_id}/chat-sessions", status_code=status.HTTP_201_CREATED)
async def create_session(
    trip_id: uuid.UUID, body: ChatSessionCreate, user: CurrentUser, db: Db
) -> ChatSessionOut:
    session = await service.create_session(db, user, trip_id, body.title)
    return _session_out(session)


@router.patch("/chat-sessions/{session_id}")
async def rename_session(
    session_id: uuid.UUID, body: ChatSessionRename, user: CurrentUser, db: Db
) -> ChatSessionOut:
    session = await service.get_own_session(db, user, session_id)
    await service.rename_session(db, session, body.title)
    return _session_out(session)


@router.delete("/chat-sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_session(session_id: uuid.UUID, user: CurrentUser, db: Db) -> Response:
    session = await service.get_own_session(db, user, session_id)
    await service.delete_session(db, session)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/chat-sessions/{session_id}/messages")
async def list_messages(session_id: uuid.UUID, user: CurrentUser, db: Db) -> list[ChatMessageOut]:
    session = await service.get_own_session(db, user, session_id)
    return await places.message_outs(db, await service.list_messages(db, session))


@router.post("/chat-sessions/{session_id}/messages")
async def send_message(
    session_id: uuid.UUID,
    body: ChatMessageIn,
    user: CurrentUser,
    db: Db,
    ai: Annotated[AiAccess, Depends(require_ai)],
    settings: Annotated[Settings, Depends(get_settings)],
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
    overpass: Annotated[OverpassClient, Depends(get_poi_source)],
    photon: Annotated[PhotonAccommodationSearch | None, Depends(get_accommodation_search)],
    weather: Annotated[WeatherSource, Depends(get_weather_source)],
    request: Request,
) -> StreamingResponse:
    """Streams server-sent events: `text`, `tool`, `proposal`, then `done` or `error`, with a
    `: ping` comment line after 15 s of silence. A dropped client cancels the turn and frees its
    lease at once (see `chat.with_heartbeat`)."""
    session = await service.get_own_session(db, user, session_id)
    # One in-flight turn per session (409). Freed when the stream ends, fails or is dropped.
    session_id = session.id  # read now: a rollback later expires the ORM object
    token = await service.begin_turn(db, session_id)
    reservation: uuid.UUID | None = None
    started = False

    async def finish() -> None:
        await service.end_turn(db, session_id, token)

    try:
        access = await get_trip_access(db, user, session.trip_id)  # current membership and role
        context = await chat.build_context(db, access, body.view, user.locale)
        ai_state = await db.get(UserAiSettings, ai.user_id)
        web_search_enabled = bool(ai_state and ai_state.web_search_enabled)
        # Atomic limit check + reservation before the stream starts, so a reached limit is a
        # plain 429. Settled by metered_client when the stream ends.
        reservation = await ai_service.reserve_usage(
            db, ai.user_id, "chat", ai.provider, ai.model, settings
        )
    except BaseException:
        await finish()
        raise

    state = request.app.state
    if not hasattr(state, "accommodation_cache"):  # shared with GET /places/accommodation
        state.accommodation_cache = new_accommodation_cache()
    lodging_search = LodgingSearch(
        photon=photon, overpass=overpass, cache=state.accommodation_cache
    )

    user_id = str(user.id)  # read now: a rollback later expires the ORM object

    def charge_poi() -> None:
        if not _limiter(request, settings).allow(user_id):
            raise ToolError("Too many place searches right now, try again in a minute.")

    def poi_source() -> PoiSource:  # one per tool call: charged once, only on a provider call
        return _ChargedSource(overpass, charge_poi)

    poi_search = NearbySearch(source=poi_source, cache=poi_cache(request))

    async def events() -> AsyncIterator[str]:
        nonlocal started
        started = True
        try:
            async with metered_client(
                db, ai, "chat", settings, check_limit=False, reservation=reservation
            ) as client:
                async for chunk in chat.with_heartbeat(
                    chat.event_stream(
                        db=db,
                        session=session,
                        access=access,
                        client=client,
                        geocoder=geocoder,
                        lodging_search=lodging_search,
                        poi_search=poi_search,
                        weather=weather,
                        web_search_enabled=web_search_enabled,
                        user_text=body.text,
                        context=context,
                        view=body.view,  # validated by build_context above
                        locale=user.locale,
                    )
                ):
                    yield chunk
        finally:
            with anyio.CancelScope(shield=True):  # a client disconnect cancels this task
                await finish()

    async def cleanup() -> None:
        # Fallback when the response ended without the stream ever starting (client gone).
        await finish()
        if not started and reservation is not None:
            await ai_service.release_usage(db, reservation)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        background=BackgroundTask(cleanup),
    )


@router.post("/chat-messages/{message_id}/confirm")
async def confirm_proposal(
    message_id: uuid.UUID,
    user: CurrentUser,
    db: Db,
    routing: Annotated[Router, Depends(get_router)],
    body: ConfirmIn | None = None,
) -> ConfirmOut:
    """Applies the proposal's ops to the trip, all of them or only `body.op_indexes` (all or
    nothing). 409 when they no longer fit. Returns what was applied, with the undo plan."""
    message, applied = await apply.confirm(
        db, user, message_id, routing, body.op_indexes if body else None
    )
    return ConfirmOut(
        message=ChatMessageOut.model_validate(message),
        applied=len(applied.op_indexes),
        proposal_applied=applied,
    )


@router.get("/chat-messages/{message_id}/preview")
async def preview_proposal(
    message_id: uuid.UUID,
    request: Request,
    user: CurrentUser,
    db: Db,
    routing: Annotated[Router, Depends(get_router)],
    settings: Annotated[Settings, Depends(get_settings)],
    ops: Annotated[str | None, Query(description="Comma-separated op indexes, default all")] = None,
) -> PreviewOut:
    """What the pending proposal's ops (all, or `ops=0,2`) would change: per affected day the stop
    count, travel minutes and warnings before and after, plus map geometry. Simulated and rolled
    back, nothing is saved. Only the chat session's owner, while still a trip member (viewers
    included), may read it; 409 when stale or already answered."""
    try:
        indexes = None if ops is None else [int(i) for i in ops.split(",")]
        if indexes is not None:
            ConfirmIn.model_validate({"op_indexes": indexes})
    except ValueError, ValidationError:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "ops must be unique comma-separated indexes"
        ) from None
    return await preview.preview(db, user, message_id, routing, request, settings, indexes)


@router.post("/chat-messages/{message_id}/add-place")
async def add_place(
    message_id: uuid.UUID, body: AddPlaceIn, user: CurrentUser, db: Db
) -> ChatMessageOut:
    """'Add to day' on a reply's place cards: a new pending proposal with one add_stop per place
    (in order), confirmed or rejected like any proposal. Writes nothing to the itinerary."""
    return await places.add_place_proposal(db, user, message_id, body)


@router.post("/chat-messages/{message_id}/reject")
async def reject_proposal(message_id: uuid.UUID, user: CurrentUser, db: Db) -> ChatMessageOut:
    return ChatMessageOut.model_validate(await apply.reject(db, user, message_id))
