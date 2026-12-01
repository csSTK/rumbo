"""A provider rate limit (Overpass 429) is answered as 429 `rate_limited`, passing Retry-After
through when the provider told us how long to wait. Other provider failures stay 502."""

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.pois import PoiRateLimitedError, PoiTimeoutError
from tests.helpers.pois import _place, _setup, _stop

NEARBY = "/api/places/nearby?near=-9.1,38.7&category=campsite"


async def test_rate_limit_with_retry_after_is_429_with_header(alice, source) -> None:  # type: ignore[no-untyped-def]
    source.error = PoiRateLimitedError("POI provider rate limit reached", 42)
    r = await alice.get(NEARBY)
    assert r.status_code == 429, r.text
    assert r.headers["Retry-After"] == "42"
    assert r.json()["code"] == "rate_limited"


async def test_rate_limit_without_retry_after_is_429_without_header(alice, source) -> None:  # type: ignore[no-untyped-def]
    source.error = PoiRateLimitedError("POI provider rate limit reached")
    r = await alice.get(NEARBY)
    assert r.status_code == 429, r.text
    assert "Retry-After" not in r.headers
    assert r.json()["code"] == "rate_limited"


async def test_rate_limit_on_day_hints_is_429_with_header(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "Evora", -7.9, 38.5))
    await db_session.flush()
    source.error = PoiRateLimitedError("POI provider rate limit reached", 7)
    r = await alice.get(f"/api/trips/{trip_id}/days/{d0.id}/hints")
    assert r.status_code == 429, r.text
    assert r.headers["Retry-After"] == "7"
    assert r.json()["code"] == "rate_limited"


async def test_other_provider_failure_stays_502_without_retry_after(alice, source) -> None:  # type: ignore[no-untyped-def]
    source.error = PoiTimeoutError("t")
    r = await alice.get(NEARBY)
    assert r.status_code == 502
    assert "Retry-After" not in r.headers


async def test_daily_cap_is_429_with_its_own_code(alice, source) -> None:  # type: ignore[no-untyped-def]
    from rumbo.integrations.pois import PoiDailyLimitError

    source.error = PoiDailyLimitError("daily cap")
    r = await alice.get(NEARBY)
    assert r.status_code == 429, r.text
    assert r.json()["code"] == "poi_daily_limit"
