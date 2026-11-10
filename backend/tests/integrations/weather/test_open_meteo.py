from collections.abc import Callable
from datetime import date

import httpx
import pytest

from rumbo.integrations.weather import (
    OpenMeteoClient,
    WeatherError,
    WeatherRateLimitedError,
    WeatherTimeoutError,
)

D1, D2 = date(2026, 11, 12), date(2026, 11, 14)


def _body(**over: object) -> dict[str, object]:
    daily: dict[str, object] = {
        "time": ["2026-11-12", "2026-11-13"],
        "weather_code": [61, 3],
        "temperature_2m_max": [14.5, 12.0],
        "temperature_2m_min": [8.0, 6.5],
        "precipitation_sum": [4.2, 0.0],
        "precipitation_probability_max": [80, 10],
        "wind_gusts_10m_max": [55.0, 30.1],
    }
    daily.update(over)
    return {"daily": daily}


def _client(handler: Callable[[httpx.Request], httpx.Response], **kw: object) -> OpenMeteoClient:
    return OpenMeteoClient(
        "https://meteo.test/v1/forecast",
        transport=httpx.MockTransport(handler),
        **kw,  # type: ignore[arg-type]
    )


def _ok(seen: list[httpx.Request] | None = None, body: object = None):  # type: ignore[no-untyped-def]
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return httpx.Response(200, json=body if body is not None else _body())

    return handler


async def test_request_params_and_parsing() -> None:
    seen: list[httpx.Request] = []
    days = await _client(_ok(seen)).forecast((-9.14, 38.72), D1, D2)
    q = seen[0].url.params
    assert q["latitude"] == "38.72" and q["longitude"] == "-9.14"
    assert q["start_date"] == "2026-11-12" and q["end_date"] == "2026-11-14"
    assert q["timezone"] == "auto"
    for f in (
        "weather_code",
        "temperature_2m_max",
        "temperature_2m_min",
        "precipitation_sum",
        "precipitation_probability_max",
        "wind_gusts_10m_max",
    ):
        assert f in q["daily"]
    assert len(days) == 2
    assert days[0].date == date(2026, 11, 12)
    assert days[0].weather_code == 61
    assert days[0].temp_max == 14.5 and days[0].temp_min == 8.0
    assert days[0].precipitation_mm == 4.2
    assert days[0].precipitation_probability == 80
    assert days[0].wind_gusts_kmh == 55.0


async def test_null_values_become_none() -> None:
    body = _body(weather_code=[None, 3], precipitation_probability_max=[None, None])
    days = await _client(_ok(body=body)).forecast((0, 0), D1, D2)
    assert days[0].weather_code is None
    assert days[0].precipitation_probability is None


async def test_malformed_day_dropped_and_bad_shape_rejected() -> None:
    body = _body(time=["nope", "2026-11-13"])
    days = await _client(_ok(body=body)).forecast((0, 0), D1, D2)
    assert [d.date for d in days] == [date(2026, 11, 13)]
    bad_bodies: list[object] = [{}, {"daily": []}, {"daily": {"time": "x"}}, [1]]
    for bad in bad_bodies:
        with pytest.raises(WeatherError):
            await _client(_ok(body=bad)).forecast((0, 0), D1, D2)
    assert await _client(_ok(body={"daily": {"time": []}})).forecast((0, 0), D1, D2) == []


async def test_short_or_wrong_typed_arrays_do_not_crash() -> None:
    body = _body(temperature_2m_max=[14.5], weather_code=["x", 3], wind_gusts_10m_max="bad")
    days = await _client(_ok(body=body)).forecast((0, 0), D1, D2)
    assert days[1].temp_max is None
    assert days[0].weather_code is None
    assert days[0].wind_gusts_kmh is None


@pytest.mark.parametrize("point", [(181, 0), (0, 91), (float("nan"), 0), (0, float("inf"))])
async def test_invalid_coordinates(point: tuple[float, float]) -> None:
    with pytest.raises(ValueError):
        await _client(_ok()).forecast(point, D1, D2)


async def test_invalid_date_range() -> None:
    with pytest.raises(ValueError):
        await _client(_ok()).forecast((0, 0), D2, D1)
    with pytest.raises(ValueError):
        await _client(_ok()).forecast((0, 0), D1, date(2026, 12, 12))


async def test_cache_hit_by_rounded_coords_and_range() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok(seen))
    a = await c.forecast((-9.1401, 38.7201), D1, D2)
    b = await c.forecast((-9.1399, 38.7199), D1, D2)
    assert a == b and len(seen) == 1
    await c.forecast((-9.1401, 38.7201), D1, date(2026, 11, 13))  # other range
    await c.forecast((-9.2, 38.72), D1, D2)  # other place
    assert len(seen) == 3


async def test_cache_expires_after_ttl() -> None:
    now = [0.0]
    seen: list[httpx.Request] = []
    c = _client(_ok(seen), clock=lambda: now[0])
    await c.forecast((0, 0), D1, D2)
    now[0] = 3 * 3600 - 1
    await c.forecast((0, 0), D1, D2)
    assert len(seen) == 1
    now[0] = 3 * 3600 + 1
    await c.forecast((0, 0), D1, D2)
    assert len(seen) == 2


async def test_cache_is_bounded() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok(seen), cache_size=2)
    for lon in (1, 2, 3):
        await c.forecast((lon, 0), D1, D2)
    await c.forecast((1, 0), D1, D2)  # evicted
    assert len(seen) == 4


async def test_errors_not_cached() -> None:
    calls = [0]

    def handler(request: httpx.Request) -> httpx.Response:
        calls[0] += 1
        return httpx.Response(500) if calls[0] == 1 else httpx.Response(200, json=_body())

    c = _client(handler)
    with pytest.raises(WeatherError):
        await c.forecast((0, 0), D1, D2)
    assert len(await c.forecast((0, 0), D1, D2)) == 2


async def test_error_mapping() -> None:
    def status(code: int, headers: dict[str, str] | None = None):  # type: ignore[no-untyped-def]
        return lambda r: httpx.Response(code, headers=headers)

    with pytest.raises(WeatherRateLimitedError) as exc:
        await _client(status(429, {"Retry-After": "30"})).forecast((0, 0), D1, D2)
    assert exc.value.retry_after == 30
    with pytest.raises(WeatherError):
        await _client(status(400)).forecast((0, 0), D1, D2)

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow")

    with pytest.raises(WeatherTimeoutError):
        await _client(boom).forecast((0, 0), D1, D2)

    def conn(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("secret-host")

    with pytest.raises(WeatherError) as exc2:
        await _client(conn).forecast((0, 0), D1, D2)
    assert "secret-host" not in str(exc2.value)

    with pytest.raises(WeatherError):
        await _client(lambda r: httpx.Response(200, content=b"not json")).forecast((0, 0), D1, D2)
