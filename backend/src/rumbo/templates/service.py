"""Trip templates: a user's saved, id-free TripSnapshot of a trip (member or public profile).

The payload is validated with `TripSnapshot` on write and on read; creating a trip from a template
goes through `trips/clone.create_trip_from_snapshot`. Every query is scoped to the owner, so a
foreign template looks like an unknown one (404).
"""

import json
import uuid
from datetime import date, timedelta

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.fx import RateSource
from rumbo.integrations.routing import Router
from rumbo.templates.models import TripTemplate
from rumbo.templates.schemas import TemplateOut
from rumbo.trips.clone import compute_clone_legs, create_trip_from_snapshot
from rumbo.trips.models import Trip
from rumbo.trips.schemas import TripOut
from rumbo.trips.service import _out
from rumbo.trips.snapshot import SnapshotProfile, build_snapshot, summarize
from rumbo.trips.snapshot_schemas import TripSnapshot

MAX_TEMPLATES_PER_USER = 100
MAX_PAYLOAD_BYTES = 1_000_000


def _unsupported() -> CodedHTTPException:
    return CodedHTTPException(
        status.HTTP_422_UNPROCESSABLE_ENTITY,
        "template_unsupported",
        "This template can no longer be read",
    )


def parse_payload(template: TripTemplate) -> TripSnapshot:
    try:
        return TripSnapshot.model_validate(template.payload)
    except ValidationError:
        raise _unsupported() from None


def to_out(template: TripTemplate, snapshot: TripSnapshot) -> TemplateOut:
    summary = summarize(snapshot)
    return TemplateOut(
        id=template.id,
        title=template.title,
        description=template.description,
        travel_style=template.travel_style,
        day_count=template.day_count,
        stay_names=summary.stay_names,
        preview_points=summary.preview_points,
        created_at=template.created_at,
        updated_at=template.updated_at,
    )


async def save_template(
    db: AsyncSession,
    user: User,
    trip: Trip,
    profile: SnapshotProfile,
    title: str,
    description: str | None,
    *,
    include_origin: bool = False,
    include_wishlist: bool = False,
    keep_source: bool = True,
) -> TemplateOut:
    """Snapshot `trip` into a new template of `user`. `keep_source=False` (a share link) leaves
    `source_trip_id` empty so the trip id never reaches the template. The 100 limit is counted
    under a lock on the user's row so parallel saves cannot pass it."""
    snapshot = await build_snapshot(
        db, trip, profile, include_origin=include_origin, include_wishlist=include_wishlist
    )
    payload = snapshot.model_dump(mode="json")
    if len(json.dumps(payload).encode()) > MAX_PAYLOAD_BYTES:
        raise CodedHTTPException(
            status.HTTP_413_CONTENT_TOO_LARGE,
            "template_too_large",
            "This trip is too large to save",
        )
    await db.execute(select(User.id).where(User.id == user.id).with_for_update())
    count = await db.scalar(
        select(func.count()).select_from(TripTemplate).where(TripTemplate.owner_user_id == user.id)
    )
    if (count or 0) >= MAX_TEMPLATES_PER_USER:
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT, "template_limit_reached", "Template limit reached"
        )
    template = TripTemplate(
        owner_user_id=user.id,
        title=title,
        description=description,
        travel_style=snapshot.trip.travel_style,
        day_count=len(snapshot.days),
        schema_version=snapshot.schema_version,
        payload=payload,
        source_trip_id=trip.id if keep_source else None,
    )
    db.add(template)
    await db.commit()
    await db.refresh(template)
    return to_out(template, snapshot)


async def _get(db: AsyncSession, user: User, template_id: uuid.UUID) -> TripTemplate:
    template = await db.scalar(
        select(TripTemplate).where(
            TripTemplate.id == template_id, TripTemplate.owner_user_id == user.id
        )
    )
    if template is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Template not found")
    return template


async def list_templates(db: AsyncSession, user: User) -> list[TemplateOut]:
    """Newest first. A template that can no longer be read is left out so it cannot break the
    list; it stays reachable by id (422 on read and use, deletable)."""
    rows = await db.scalars(
        select(TripTemplate)
        .where(TripTemplate.owner_user_id == user.id)
        .order_by(TripTemplate.created_at.desc(), TripTemplate.id.desc())
    )
    out: list[TemplateOut] = []
    for template in rows:
        try:
            out.append(to_out(template, parse_payload(template)))
        except CodedHTTPException:
            continue
    return out


async def get_template(db: AsyncSession, user: User, template_id: uuid.UUID) -> TemplateOut:
    template = await _get(db, user, template_id)
    return to_out(template, parse_payload(template))


async def update_template(
    db: AsyncSession,
    user: User,
    template_id: uuid.UUID,
    fields: dict[str, str | None],
) -> TemplateOut:
    template = await _get(db, user, template_id)
    snapshot = parse_payload(template)
    for name, value in fields.items():
        setattr(template, name, value)
    await db.commit()
    await db.refresh(template)
    return to_out(template, snapshot)


async def delete_template(db: AsyncSession, user: User, template_id: uuid.UUID) -> None:
    template = await _get(db, user, template_id)
    await db.delete(template)
    await db.commit()


async def load_for_use(
    db: AsyncSession, user: User, template_id: uuid.UUID
) -> tuple[TripTemplate, TripSnapshot]:
    template = await _get(db, user, template_id)
    return template, parse_payload(template)


async def create_trip(
    db: AsyncSession,
    user: User,
    routing: Router,
    template: TripTemplate,
    snapshot: TripSnapshot,
    title: str | None,
    start_date: date | None,
    rates: RateSource | None = None,
) -> TripOut:
    """A new trip owned by `user`: with `start_date` it spans the template's day count, else it
    is undated. Legs are routed after the commit."""
    trip, pairs = await create_trip_from_snapshot(
        db,
        user,
        snapshot,
        title or template.title,
        start_date,
        span=timedelta(days=max(len(snapshot.days) - 1, 0)),
        rates=rates,
    )
    await compute_clone_legs(db, trip, routing, pairs, user.id)
    return await _out(db, trip, "owner")
