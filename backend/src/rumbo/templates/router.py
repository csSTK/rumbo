import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.budget.fx import get_rate_source
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.fx import RateSource
from rumbo.integrations.routing import Router, get_router
from rumbo.templates import service
from rumbo.templates.schemas import TemplateCreate, TemplateOut, TemplateUpdate, TemplateUse
from rumbo.trips import sharing
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.schemas import TripOut
from rumbo.trips.sharing_router import _rate_limit as share_rate_limit
from rumbo.trips.template_limit import enforce_template_limit

router = APIRouter(tags=["templates"])

Db = Annotated[AsyncSession, Depends(get_session)]
User_ = Annotated[User, Depends(current_user)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Cfg = Annotated[Settings, Depends(get_settings)]


@router.post("/trips/{trip_id}/templates", status_code=status.HTTP_201_CREATED)
async def save_from_trip(
    trip_id: uuid.UUID,
    body: TemplateCreate,
    request: Request,
    access: AnyMember,
    db: Db,
    settings: Cfg,
) -> TemplateOut:
    enforce_template_limit(request, settings, access.user.id)
    return await service.save_template(
        db, access.user, access.trip, "member", body.title, body.description
    )


@router.post(
    "/shared/{token}/templates",
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(share_rate_limit)],
)
async def save_from_share(
    token: str, body: TemplateCreate, request: Request, user: User_, db: Db, settings: Cfg
) -> TemplateOut:
    trip, include_origin, include_wishlist = await sharing.resolve_link(db, token)
    enforce_template_limit(request, settings, user.id)
    return await service.save_template(
        db,
        user,
        trip,
        "public",
        body.title,
        body.description,
        include_origin=include_origin,
        include_wishlist=include_wishlist,
        keep_source=False,
    )


@router.get("/templates")
async def list_templates(user: User_, db: Db) -> list[TemplateOut]:
    return await service.list_templates(db, user)


@router.get("/templates/{template_id}")
async def get_template(template_id: uuid.UUID, user: User_, db: Db) -> TemplateOut:
    return await service.get_template(db, user, template_id)


@router.patch("/templates/{template_id}")
async def update_template(
    template_id: uuid.UUID, body: TemplateUpdate, user: User_, db: Db
) -> TemplateOut:
    return await service.update_template(db, user, template_id, body.model_dump(exclude_unset=True))


@router.delete("/templates/{template_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_template(template_id: uuid.UUID, user: User_, db: Db) -> Response:
    await service.delete_template(db, user, template_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/templates/{template_id}/trips", status_code=status.HTTP_201_CREATED)
async def create_trip_from_template(
    template_id: uuid.UUID,
    body: TemplateUse,
    request: Request,
    user: User_,
    db: Db,
    settings: Cfg,
    routing: Annotated[Router, Depends(get_router)],
    rates: Annotated[RateSource, Depends(get_rate_source)],
) -> TripOut:
    template, snapshot = await service.load_for_use(db, user, template_id)
    enforce_template_limit(request, settings, user.id)
    return await service.create_trip(
        db, user, routing, template, snapshot, body.title, body.start_date, rates
    )
