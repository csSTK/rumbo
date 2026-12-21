"""HTTP helpers shared by the POI routes and the planner's overnight suggestions: the provider
failure mapping and the app-wide POI cache accessor."""

from fastapi import HTTPException, Request, status

from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.daily_cap import DAILY_RETRY_AFTER
from rumbo.integrations.pois import PoiDailyLimitError, PoiError, PoiRateLimitedError
from rumbo.pois.service import PoiCache, new_cache


def provider_failure(exc: PoiError) -> HTTPException:
    """A provider rate limit is a 429 (with Retry-After when the provider gave one); any other
    provider failure is a 502."""
    if isinstance(exc, PoiDailyLimitError):
        return CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "poi_daily_limit",
            "The daily place-search limit of this server is reached",
            {"Retry-After": str(DAILY_RETRY_AFTER)},
        )
    if isinstance(exc, PoiRateLimitedError):
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after is not None else None
        return HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS, "POI provider is busy, try again shortly", headers
        )
    return HTTPException(status.HTTP_502_BAD_GATEWAY, "POI search failed")


def poi_cache(request: Request) -> PoiCache:
    """The POI cache shared with the places routes (same app state entry)."""
    state = request.app.state
    if not hasattr(state, "poi_cache"):
        state.poi_cache = new_cache()
    cache: PoiCache = state.poi_cache
    return cache
