"""Instance-wide daily caps on shared upstream quotas (rumbo-d9v.3)."""

import httpx
import pytest

from rumbo.config import Settings
from rumbo.integrations.daily_cap import DailyCap, shared_cap
from rumbo.integrations.geocoding import (
    GeocodingDailyLimitError,
    GeocodingError,
    MapTilerGeocoder,
    PhotonAccommodationSearch,
)
from rumbo.integrations.pois import OverpassClient, PoiCategory, PoiDailyLimitError
from rumbo.integrations.pois.base import PoiRateLimitedError
from rumbo.integrations.routing import OrsRouter, RoutingDailyLimitError, RoutingQuotaError

A = (-9.14, 38.72)
B = (-8.61, 41.15)


class Counting:
    """An httpx transport that counts the requests that reach it."""

    def __init__(self, body: object) -> None:
        self.calls = 0
        self._body = body

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls += 1
        return httpx.Response(200, json=self._body)


def _transport(body: object) -> tuple[httpx.MockTransport, Counting]:
    counting = Counting(body)
    return httpx.MockTransport(counting), counting


def test_cap_allows_the_limit_then_refuses() -> None:
    cap = DailyCap(2)
    assert [cap.take(), cap.take(), cap.take()] == [True, True, False]


def test_shared_cap_is_one_counter_per_name_and_follows_the_limit() -> None:
    first = shared_cap("test-shared", 1)
    assert first.take() is True
    assert shared_cap("test-shared", 1).take() is False
    assert shared_cap("test-other", 1).take() is True
    assert shared_cap("test-shared", 5).take() is True  # raised limit applies


async def test_ors_route_over_the_cap_is_refused_without_a_request() -> None:
    transport, seen = _transport(
        {
            "features": [
                {
                    "properties": {"summary": {"distance": 1, "duration": 1}},
                    "geometry": {"type": "LineString", "coordinates": [[0, 0], [1, 1]]},
                }
            ]
        }
    )
    router = OrsRouter("k", transport=transport, daily_cap=DailyCap(1))
    await router.route(A, B, "car")
    with pytest.raises(RoutingDailyLimitError):
        await router.route(A, B, "car")
    assert seen.calls == 1
    assert issubclass(RoutingDailyLimitError, RoutingQuotaError)


async def test_ors_matrix_over_the_cap_is_refused_without_a_request() -> None:
    transport, seen = _transport({"durations": [[0, 5], [5, 0]]})
    router = OrsRouter("k", transport=transport, matrix_daily_cap=DailyCap(1))
    await router.matrix([A, B], "car")
    with pytest.raises(RoutingDailyLimitError):
        await router.matrix([A, B], "car")
    assert seen.calls == 1


async def test_ors_matrix_and_route_have_separate_caps() -> None:
    transport, seen = _transport({"durations": [[0, 5], [5, 0]]})
    router = OrsRouter(
        "k", transport=transport, daily_cap=DailyCap(1), matrix_daily_cap=DailyCap(1)
    )
    await router.matrix([A, B], "car")
    assert seen.calls == 1  # the matrix call did not use the route cap
    assert router._daily_cap.take() is True  # noqa: SLF001


async def test_maptiler_over_the_cap_is_refused_without_a_request() -> None:
    transport, seen = _transport({"features": []})
    geocoder = MapTilerGeocoder("k", transport=transport, daily_cap=DailyCap(1))
    await geocoder.search("cabo")
    with pytest.raises(GeocodingDailyLimitError):
        await geocoder.search("cabo")
    assert seen.calls == 1
    assert issubclass(GeocodingDailyLimitError, GeocodingError)


async def test_photon_over_the_cap_is_refused_without_a_request() -> None:
    transport, seen = _transport({"features": []})
    photon = PhotonAccommodationSearch(
        "https://photon.test", transport=transport, daily_cap=DailyCap(1)
    )
    await photon.search("hotel sol")
    with pytest.raises(GeocodingDailyLimitError):
        await photon.search("hotel sol")
    assert seen.calls == 1


async def test_overpass_over_the_cap_is_refused_without_a_request() -> None:
    transport, seen = _transport({"elements": []})
    client = OverpassClient("https://overpass.test/api", transport=transport, daily_cap=DailyCap(1))
    await client.search_around(A, 1000, [PoiCategory.CAMPSITE])
    with pytest.raises(PoiDailyLimitError):
        await client.search_around(A, 1000, [PoiCategory.CAMPSITE])
    assert seen.calls == 1
    assert issubclass(PoiDailyLimitError, PoiRateLimitedError)


def test_dependencies_hand_out_the_shared_caps_from_settings() -> None:
    from rumbo.integrations.geocoding import get_geocoder
    from rumbo.integrations.pois import get_poi_source
    from rumbo.integrations.routing import get_router

    settings = Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        geocoding_daily_limit=7,
        routing_daily_limit=8,
        routing_matrix_daily_limit=9,
        poi_daily_limit=10,
    )
    assert get_geocoder(settings)._daily_cap.limit == 7  # noqa: SLF001
    router = get_router(settings)
    assert (router._daily_cap.limit, router._matrix_daily_cap.limit) == (8, 9)  # noqa: SLF001
    assert get_poi_source(settings)._daily_cap.limit == 10  # noqa: SLF001
    assert shared_cap("geocoding", 7) is get_geocoder(settings)._daily_cap  # noqa: SLF001


def test_default_daily_limits_match_the_free_tiers() -> None:
    s = Settings(database_url="postgresql+asyncpg://x:x@localhost/x")
    assert (s.geocoding_daily_limit, s.routing_daily_limit) == (3000, 2000)
    assert (s.routing_matrix_daily_limit, s.poi_daily_limit) == (500, 5000)
