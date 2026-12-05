"""Shared stay renumbering helpers, used by the itinerary and stays services.

Lives apart from `stays_service` so `itinerary_service` can import it at module level without
an import cycle (`stays_service` imports `itinerary_service`).
"""

import uuid

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.trips.models import Stay
from rumbo.trips.ordering import PARK


async def live_stays(db: AsyncSession, trip_id: uuid.UUID) -> list[Stay]:
    with db.no_autoflush:
        rows = await db.scalars(
            select(Stay)
            .where(Stay.trip_id == trip_id, Stay.deleted_at.is_(None))
            .order_by(Stay.position)
        )
        return list(rows)


async def resequence_stays(db: AsyncSession, order: list[Stay], new: Stay | None = None) -> None:
    """Number `order` 0..n-1; `new` (a stay not stored yet) keeps its slot but is not written."""
    changed = [(s, i) for i, s in enumerate(order) if s is not new and s.position != i]
    if not changed:
        return
    with db.no_autoflush:
        await db.execute(
            update(Stay)
            .where(Stay.id.in_([s.id for s, _ in changed]))
            .values(position=Stay.position + PARK)
            .execution_options(synchronize_session=False)
        )
    for stay, pos in changed:
        set_committed_value(stay, "position", stay.position + PARK)
        stay.position = pos
    await db.flush()
