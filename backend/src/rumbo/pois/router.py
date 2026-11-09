from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.integrations.geocoding import (
    Geocoder,
    GeocodingError,
    GeocodingNotConfiguredError,
    get_geocoder,
)
from rumbo.pois.schemas import PlaceOut, parse_near
from rumbo.pois.service import to_out, upsert_places

router = APIRouter(prefix="/places", tags=["places"])


def _near(
    near: Annotated[str | None, Query(description="lon,lat bias")] = None,
) -> tuple[float, float] | None:
    if near is None:
        return None
    try:
        return parse_near(near)
    except ValueError:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "near: invalid value") from None


@router.get("/search")
async def search_places(
    q: Annotated[str, Query(min_length=1, max_length=200)],
    near: Annotated[tuple[float, float] | None, Depends(_near)],
    user: Annotated[User, Depends(current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
) -> list[PlaceOut]:
    try:
        results = await geocoder.search(q, near)
    except GeocodingNotConfiguredError:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Place search unavailable"
        ) from None
    except GeocodingError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Place search failed") from None
    places = await upsert_places(session, results)
    await session.commit()
    return [to_out(p) for p in places]
