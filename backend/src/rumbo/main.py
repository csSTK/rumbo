from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import APIRouter, Depends, FastAPI, Response, status
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.router import router as ai_settings_router
from rumbo.assistant.router import router as assistant_router
from rumbo.auth.router import me_router
from rumbo.auth.router import router as auth_router
from rumbo.bookings.inbox_router import router as inbox_router
from rumbo.bookings.router import router as bookings_router
from rumbo.budget.router import router as budget_router
from rumbo.calendar_feeds.public_router import public_router as calendar_public_router
from rumbo.calendar_feeds.router import router as calendar_feed_router
from rumbo.calendar_sync.router import link_router as calendar_link_router
from rumbo.calendar_sync.router import router as calendar_account_router
from rumbo.checklist.router import router as checklist_router
from rumbo.common.db import dispose_engine, get_session
from rumbo.common.errors import register_error_handlers
from rumbo.common.log_redaction import install_access_log_redaction
from rumbo.common.nul_text import UnstorableTextMiddleware
from rumbo.common.security_headers import ReferrerPolicyMiddleware, with_referrer_policy
from rumbo.config import check_startup, get_settings, log_missing_secret_key
from rumbo.documents.router import router as documents_router
from rumbo.holidays.router import router as holidays_router
from rumbo.journal.router import router as journal_router
from rumbo.notifications.router import push_router
from rumbo.notifications.router import router as notifications_router
from rumbo.planner.router import router as planner_router
from rumbo.pois.router import low_emission_router, tolls_router
from rumbo.pois.router import router as places_router
from rumbo.pois.router import trip_router as trip_pois_router
from rumbo.polls.router import router as polls_router
from rumbo.sync.router import router as sync_router
from rumbo.sync.tables import new_place_quota
from rumbo.templates.router import router as templates_router
from rumbo.trips.itinerary_router import router as itinerary_router
from rumbo.trips.join_router import router as join_router
from rumbo.trips.matrix_router import router as matrix_router
from rumbo.trips.router import invitations_router
from rumbo.trips.router import router as trips_router
from rumbo.trips.sharing_router import router as share_link_router
from rumbo.trips.sharing_router import shared_router
from rumbo.trips.transit_router import router as transit_router
from rumbo.visited.router import router as visited_router
from rumbo.wishlist.router import router as wishlist_router


class HealthResponse(BaseModel):
    status: str
    database: str


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    check_startup(settings)
    log_missing_secret_key(settings)
    yield
    await dispose_engine()


def create_app() -> FastAPI:
    docs = get_settings().api_docs
    app = FastAPI(
        title="Rumbo",
        docs_url="/api/docs" if docs else None,
        redoc_url=None,
        openapi_url="/api/openapi.json" if docs else None,
        lifespan=lifespan,
    )
    register_error_handlers(app)
    install_access_log_redaction()
    app.state.place_quota = new_place_quota()

    # Share tokens live in URLs; never leak them via Referer. Unhandled 500s are built
    # outside user middleware, so their handler gets the header too.
    app.add_middleware(UnstorableTextMiddleware)
    app.add_middleware(ReferrerPolicyMiddleware)
    app.add_exception_handler(Exception, with_referrer_policy(app.exception_handlers[Exception]))

    api = APIRouter(prefix="/api")

    @api.get("/health", responses={503: {"model": HealthResponse}})
    async def health(
        response: Response, session: Annotated[AsyncSession, Depends(get_session)]
    ) -> HealthResponse:
        try:
            await session.execute(text("SELECT 1"))
        except Exception:
            response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
            return HealthResponse(status="degraded", database="unavailable")
        return HealthResponse(status="ok", database="ok")

    api.include_router(auth_router)
    api.include_router(me_router)
    api.include_router(calendar_account_router)
    api.include_router(calendar_link_router)
    api.include_router(ai_settings_router)
    api.include_router(places_router)
    api.include_router(tolls_router)
    api.include_router(low_emission_router)
    api.include_router(trip_pois_router)
    api.include_router(trips_router)
    api.include_router(invitations_router)
    api.include_router(itinerary_router)
    api.include_router(transit_router)
    api.include_router(matrix_router)
    api.include_router(share_link_router)
    api.include_router(join_router)
    api.include_router(calendar_feed_router)
    api.include_router(calendar_public_router)
    api.include_router(shared_router)
    api.include_router(templates_router)
    api.include_router(bookings_router)
    api.include_router(journal_router)
    api.include_router(inbox_router)
    api.include_router(budget_router)
    api.include_router(planner_router)
    api.include_router(checklist_router)
    api.include_router(wishlist_router)
    api.include_router(holidays_router)
    api.include_router(visited_router)
    api.include_router(polls_router)
    api.include_router(sync_router)
    api.include_router(assistant_router)
    api.include_router(documents_router)
    api.include_router(push_router)
    api.include_router(notifications_router)
    app.include_router(api)
    return app


app = create_app()
