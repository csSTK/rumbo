import uuid
from datetime import UTC, date, datetime, timedelta

import pytest

from rumbo.integrations.weather import (
    DailyForecast,
    WeatherError,
    WeatherRateLimitedError,
    WeatherTimeoutError,
    get_weather_source,
)
from rumbo.planner import feasibility as f
from tests.helpers.trips import _day, _place, _stop, _trip

D0 = uuid.uuid4()


def fc(**kw) -> DailyForecast:  # type: ignore[no-untyped-def]
    base = dict(
        date=date(2026, 11, 9),
        weather_code=1,
        temp_max=20.0,
        temp_min=10.0,
        precipitation_mm=0.0,
        precipitation_probability=0,
        wind_gusts_kmh=20.0,
    )
    return DailyForecast(**{**base, **kw})  # type: ignore[arg-type]


def weather_issues(forecast: DailyForecast) -> list[f.Issue]:
    return f.check_weather([f.DayData(D0, 0)], {D0: forecast})


def test_clear_day_has_no_issue() -> None:
    assert weather_issues(fc()) == []


def test_missing_values_have_no_issue() -> None:
    blank = fc(temp_max=None, precipitation_mm=None, precipitation_probability=None)
    assert weather_issues(blank.__class__(**{**blank.__dict__, "wind_gusts_kmh": None})) == []


def test_heavy_rain_threshold() -> None:
    assert weather_issues(fc(precipitation_mm=f.WEATHER_HEAVY_RAIN_MM - 0.1)) == []
    out = weather_issues(fc(precipitation_mm=f.WEATHER_HEAVY_RAIN_MM))
    assert [(i.code, i.severity, i.day_id) for i in out] == [("weather", "warning", D0)]


def test_likely_rain_threshold() -> None:
    likely = f.WEATHER_RAIN_LIKELY_PERCENT
    low = f.WEATHER_RAIN_LIKELY_MM
    assert weather_issues(fc(precipitation_probability=likely, precipitation_mm=low - 0.1)) == []
    assert weather_issues(fc(precipitation_probability=likely - 1, precipitation_mm=low)) == []
    out = weather_issues(fc(precipitation_probability=likely, precipitation_mm=low))
    assert len(out) == 1 and "rain" in out[0].message.lower()


def test_gusts_threshold() -> None:
    assert weather_issues(fc(wind_gusts_kmh=f.WEATHER_GUSTS_KMH - 0.1)) == []
    out = weather_issues(fc(wind_gusts_kmh=f.WEATHER_GUSTS_KMH))
    assert len(out) == 1 and "gust" in out[0].message.lower()


def test_heat_threshold() -> None:
    assert weather_issues(fc(temp_max=f.WEATHER_HEAT_C - 0.1)) == []
    out = weather_issues(fc(temp_max=f.WEATHER_HEAT_C))
    assert len(out) == 1 and "hot" in out[0].message.lower()


def test_thresholds_are_the_agreed_values() -> None:
    assert (f.WEATHER_HEAVY_RAIN_MM, f.WEATHER_RAIN_LIKELY_PERCENT, f.WEATHER_RAIN_LIKELY_MM) == (
        20,
        80,
        10,
    )
    assert (f.WEATHER_GUSTS_KMH, f.WEATHER_HEAT_C) == (75, 38)


def test_run_checks_without_forecasts_has_no_weather() -> None:
    out = f.run_checks(f.TripData(), [f.DayData(D0, 0)], [], [])
    assert "weather" not in [i.code for i in out]


def test_run_checks_includes_weather_for_a_day() -> None:
    out = f.run_checks(
        f.TripData(), [f.DayData(D0, 0)], [], [], forecasts={D0: fc(wind_gusts_kmh=90)}
    )
    assert "weather" in [i.code for i in out]


# --- service / endpoints with a fake source ---------------------------------------------------


def today() -> date:
    return datetime.now(UTC).date()


class FakeWeather:
    def __init__(
        self,
        stormy: bool = True,
        fail: bool = False,
        bad_date: date | None = None,
        error: WeatherError | None = None,
    ) -> None:
        self.bad_date = bad_date
        self.error = error
        self.calls: list[tuple[tuple[float, float], date, date]] = []
        self.stormy = stormy
        self.fail = fail

    async def forecast(self, point, start, end):  # type: ignore[no-untyped-def]
        self.calls.append((point, start, end))
        if self.error:
            raise self.error
        if self.fail or (self.bad_date and start <= self.bad_date <= end):
            raise WeatherError("down")
        n = (end - start).days + 1
        return [
            fc(date=start + timedelta(days=i), wind_gusts_kmh=90 if self.stormy else 10)
            for i in range(n)
        ]


async def _setup(a, db_session, offsets: list[int]):  # type: ignore[no-untyped-def]
    """One day per offset; days are consecutive, so the trip starts at today + offsets[0]."""
    t = await _trip(a, start_date=(today() + timedelta(days=offsets[0])).isoformat())
    place = await _place(db_session, "Cabo da Roca")
    days = []
    for _ in offsets:
        d = await _day(a, t)
        await _stop(a, t, d["id"], place)
        days.append(d)
    return t, days


async def test_only_in_window_days_are_requested(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t, days = await _setup(a, db_session, list(range(-2, 18)))
    r = await a.get(f"/api/trips/{t}/weather")
    assert r.status_code == 200, r.text
    got = r.json()
    assert [d["day_id"] for d in got] == [d["id"] for d in days[2:17]]
    assert got[0]["date"] == today().isoformat()
    assert got[-1]["date"] == (today() + timedelta(days=14)).isoformat()
    assert all(s <= e for _, s, e in src.calls)
    assert min(s for _, s, _ in src.calls) >= today()
    assert max(e for _, _, e in src.calls) <= today() + timedelta(days=14)
    assert len(src.calls) == 1  # one location


async def test_summary_fields_and_overnight_location(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t = await _trip(a, start_date=today().isoformat())
    first = await _place(db_session, "First")
    second = await _place(db_session, "Second")
    d = await _day(a, t)
    s0 = await _stop(a, t, d["id"], first)
    await _stop(a, t, d["id"], second)
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"overnight_stop_id": s0["id"]})
    assert r.status_code == 200, r.text
    row = (await a.get(f"/api/trips/{t}/weather")).json()[0]
    assert row["location_name"] == "First"
    assert set(row) >= {
        "day_id",
        "date",
        "weather_code",
        "temp_max",
        "temp_min",
        "precipitation_mm",
        "precipitation_probability",
        "wind_gusts_kmh",
        "location_name",
    }


async def test_last_stop_is_used_without_overnight(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t = await _trip(a, start_date=today().isoformat())
    first = await _place(db_session, "First")
    second = await _place(db_session, "Second")
    d = await _day(a, t)
    await _stop(a, t, d["id"], first)
    await _stop(a, t, d["id"], second)
    assert (await a.get(f"/api/trips/{t}/weather")).json()[0]["location_name"] == "Second"


async def test_feasibility_endpoint_gets_weather_issue(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_weather_source] = lambda: FakeWeather()  # type: ignore[attr-defined]
    t, days = await _setup(a, db_session, [0])
    issues = (await a.get(f"/api/trips/{t}/feasibility")).json()
    weather = [i for i in issues if i["code"] == "weather"]
    assert len(weather) == 1 and weather[0]["day_id"] == days[0]["id"]


@pytest.mark.parametrize("path", ["feasibility", "weather"])
async def test_outage_gives_no_weather_and_no_error(make_actor, db_session, path) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_weather_source] = lambda: FakeWeather(fail=True)  # type: ignore[attr-defined]
    t, _ = await _setup(a, db_session, [0])
    r = await a.get(f"/api/trips/{t}/{path}")
    assert r.status_code == 200, r.text
    assert "weather" not in [i.get("code") for i in r.json()]
    if path == "weather":
        assert r.json() == []


async def test_no_start_date_or_out_of_window_makes_no_calls(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t)
    await _stop(a, t, d["id"], place)
    assert (await a.get(f"/api/trips/{t}/weather")).json() == []
    assert (await a.get(f"/api/trips/{t}/feasibility")).status_code == 200
    assert src.calls == []


async def test_weather_access(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    b = await make_actor("b@example.com")
    for x in (a, viewer, b):
        x.app.dependency_overrides[get_weather_source] = lambda: FakeWeather()  # type: ignore[attr-defined]
    t, _ = await _setup(a, db_session, [0])
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    assert (await viewer.get(f"/api/trips/{t}/weather")).status_code == 200
    assert (await b.get(f"/api/trips/{t}/weather")).status_code == 404


async def test_calls_per_trip_are_capped(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.planner import service

    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t = await _trip(a, start_date=today().isoformat())
    for i in range(service.MAX_WEATHER_LOCATIONS + 3):
        from rumbo.trips.models import Place

        p = Place(name=f"P{i}", location=(-9.5 + i, 38.0), country_code="PT", timezone="UTC")
        db_session.add(p)
        await db_session.commit()
        d = await _day(a, t)
        await _stop(a, t, d["id"], str(p.id))
    assert (await a.get(f"/api/trips/{t}/weather")).status_code == 200
    assert len(src.calls) == service.MAX_WEATHER_LOCATIONS


async def test_boundary_day_error_retries_without_last_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    bad = today() + timedelta(days=2)
    src = FakeWeather(bad_date=bad)
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t, days = await _setup(a, db_session, [0, 1, 2])
    got = (await a.get(f"/api/trips/{t}/weather")).json()
    assert [d["day_id"] for d in got] == [d["id"] for d in days[:2]]
    assert len(src.calls) == 2  # first attempt, one retry without the last day


@pytest.mark.parametrize(
    "error", [WeatherTimeoutError("slow"), WeatherRateLimitedError("limit", 60)]
)
async def test_timeout_and_rate_limit_are_not_retried(make_actor, db_session, error) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    src = FakeWeather(error=error)
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t, _ = await _setup(a, db_session, [0, 1, 2])
    r = await a.get(f"/api/trips/{t}/weather")
    assert r.status_code == 200 and r.json() == []
    assert len(src.calls) == 1  # one location, no retry


# --- days without stops: stay place, else trip destination --------------------------------------


async def _named(db_session, name: str, lon: float):  # type: ignore[no-untyped-def]
    from rumbo.trips.models import Place

    p = Place(
        name=name,
        location=(lon, 38.0),
        country_code="PT",
        timezone="UTC",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(p)
    await db_session.commit()
    return str(p.id)


async def test_day_without_stops_uses_its_stay_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.trips.test_stays_api import _stay

    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t = await _trip(a, start_date=today().isoformat())
    stay_place = await _named(db_session, "Porto", -8.61)
    await _stay(a, t, stay_place, 2)
    got = (await a.get(f"/api/trips/{t}/weather")).json()
    assert len(got) == 2 and {g["location_name"] for g in got} == {"Porto"}
    assert [p for p, _, _ in src.calls] == [(-8.61, 38.0)]


async def test_day_without_stay_or_stops_uses_trip_destination(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    dest = await _named(db_session, "Faro", -7.93)
    t = await _trip(a, start_date=today().isoformat(), destination_place_id=dest)
    d = await _day(a, t)
    got = (await a.get(f"/api/trips/{t}/weather")).json()
    assert [(g["day_id"], g["location_name"]) for g in got] == [(d["id"], "Faro")]
    assert [p for p, _, _ in src.calls] == [(-7.93, 38.0)]


async def test_stay_place_wins_over_destination(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.trips.test_stays_api import _stay

    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_weather_source] = lambda: FakeWeather()  # type: ignore[attr-defined]
    dest = await _named(db_session, "Faro", -7.93)
    t = await _trip(a, start_date=today().isoformat(), destination_place_id=dest)
    await _stay(a, t, await _named(db_session, "Porto", -8.61), 1)
    got = (await a.get(f"/api/trips/{t}/weather")).json()
    assert [g["location_name"] for g in got] == ["Porto"]


async def test_day_without_stops_stay_or_destination_has_no_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t = await _trip(a, start_date=today().isoformat())
    await _day(a, t)
    assert (await a.get(f"/api/trips/{t}/weather")).json() == []
    assert src.calls == []


async def test_day_with_stops_ignores_stay_and_destination(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_weather_source] = lambda: FakeWeather()  # type: ignore[attr-defined]
    dest = await _named(db_session, "Faro", -7.93)
    t = await _trip(a, start_date=today().isoformat(), destination_place_id=dest)
    d = await _day(a, t)
    await _stop(a, t, d["id"], await _named(db_session, "Evora", -7.9))
    got = (await a.get(f"/api/trips/{t}/weather")).json()
    assert [g["location_name"] for g in got] == ["Evora"]


async def test_stay_only_days_respect_window_and_location_cap(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.planner import service
    from tests.trips.test_stays_api import _stay

    a = await make_actor("a@example.com")
    src = FakeWeather()
    a.app.dependency_overrides[get_weather_source] = lambda: src  # type: ignore[attr-defined]
    t = await _trip(a, start_date=(today() - timedelta(days=1)).isoformat())
    n = service.MAX_WEATHER_LOCATIONS + 2
    for i in range(n):
        await _stay(a, t, await _named(db_session, f"S{i}", -9.0 + i), 1)
    got = (await a.get(f"/api/trips/{t}/weather")).json()
    assert all(g["date"] >= today().isoformat() for g in got)
    assert len(src.calls) == service.MAX_WEATHER_LOCATIONS
    assert len(got) == service.MAX_WEATHER_LOCATIONS  # day 0 (yesterday) is skipped
