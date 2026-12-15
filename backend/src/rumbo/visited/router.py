import datetime as dt
from collections.abc import Callable
from typing import Annotated

from fastapi import APIRouter, Depends, Response
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.visited import service
from rumbo.visited.schemas import VisitedOut

router = APIRouter(prefix="/me", tags=["visited"])

Clock = Callable[[], dt.datetime]


def get_clock() -> Clock:
    """The current time source; tests override it."""
    return lambda: dt.datetime.now(dt.UTC)


@router.get("/visited")
async def my_visited(
    response: Response,
    user: Annotated[User, Depends(current_user)],
    db: Annotated[AsyncSession, Depends(get_session)],
    clock: Annotated[Clock, Depends(get_clock)],
) -> VisitedOut:
    """My own Where I've been result (never another user's), cached by input fingerprint."""
    response.headers["Cache-Control"] = "no-store"
    out = await service.get_visited(db, user.id, clock())
    await db.commit()
    return out
