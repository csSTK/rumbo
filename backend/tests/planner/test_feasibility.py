import uuid
from datetime import date, time

import pytest

from rumbo.planner import feasibility as f

D0, D1, D2 = (uuid.uuid4() for _ in range(3))
S = [uuid.uuid4() for _ in range(8)]
START = date(2026, 11, 9)  # a Monday


def stop(i: int, day: uuid.UUID, pos: int, **kw) -> f.StopData:  # type: ignore[no-untyped-def]
    return f.StopData(id=S[i], day_id=day, position=pos, **kw)


def leg(a: int, b: int, minutes: int = 60, km: float = 50, mode: str = "drive") -> f.LegData:
    return f.LegData(S[a], S[b], mode, int(km * 1000), minutes * 60)


def trip(**kw) -> f.TripData:  # type: ignore[no-untyped-def]
    return f.TripData(**{"start_date": START, **kw})


def days(*ids: uuid.UUID) -> list[f.DayData]:
    return [f.DayData(id=d, position=i) for i, d in enumerate(ids)]


def codes(issues: list[f.Issue]) -> list[str]:
    return [i.code for i in issues]


# drive_time_exceeded
def test_drive_time_exceeded_positive() -> None:
    stops = [stop(0, D0, 0), stop(1, D0, 1), stop(2, D0, 2)]
    legs = [leg(0, 1, 300), leg(1, 2, 250)]
    out = f.check_drive_time(trip(max_drive_minutes_per_day=480), days(D0), stops, legs)
    assert codes(out) == ["drive_time_exceeded"]
    assert out[0].day_id == D0 and out[0].severity == "warning"


def test_drive_time_exceeded_negative_and_default() -> None:
    stops = [stop(0, D0, 0), stop(1, D0, 1)]
    assert (
        f.check_drive_time(trip(max_drive_minutes_per_day=480), days(D0), stops, [leg(0, 1, 480)])
        == []
    )
    # default threshold applies when the trip has none; non-drive legs do not count
    assert codes(f.check_drive_time(trip(), days(D0), stops, [leg(0, 1, 600)])) == [
        "drive_time_exceeded"
    ]
    assert f.check_drive_time(trip(), days(D0), stops, [leg(0, 1, 600, mode="ferry")]) == []


def test_cross_day_leg_counts_for_destination_day() -> None:
    stops = [stop(0, D0, 0), stop(1, D1, 0)]
    out = f.check_drive_time(
        trip(max_drive_minutes_per_day=60), days(D0, D1), stops, [leg(0, 1, 90)]
    )
    assert [i.day_id for i in out] == [D1]


def test_missing_legs_do_not_crash() -> None:
    stops = [stop(0, D0, 0), stop(1, D0, 1)]
    assert f.check_drive_time(trip(), days(D0), stops, []) == []
    assert f.check_day_overfull(trip(), days(D0), stops, []) == []


# day_overfull
def test_day_overfull_positive() -> None:
    stops = [stop(0, D0, 0, duration_minutes=300), stop(1, D0, 1, duration_minutes=300)]
    out = f.check_day_overfull(trip(), days(D0), stops, [leg(0, 1, 300)])
    assert codes(out) == ["day_overfull"] and out[0].day_id == D0


def test_day_overfull_negative_and_arrival_departure_fallback() -> None:
    stops = [stop(0, D0, 0, duration_minutes=120), stop(1, D0, 1, duration_minutes=120)]
    assert f.check_day_overfull(trip(), days(D0), stops, [leg(0, 1, 300)]) == []
    # duration derived from planned times when duration_minutes is empty
    long = [stop(0, D0, 0, planned_arrival=time(8), planned_departure=time(23))]
    assert codes(f.check_day_overfull(trip(), days(D0), long, [])) == ["day_overfull"]


# closed
def test_closed_positive() -> None:
    stops = [stop(0, D0, 0, planned_arrival=time(20), opening_hours="Mo-Fr 09:00-17:00")]
    out = f.check_closed(trip(), days(D0), stops)
    assert codes(out) == ["closed"] and out[0].stop_id == S[0]


def test_closed_negative_unknown_or_open() -> None:
    open_ = stop(0, D0, 0, planned_arrival=time(10), opening_hours="Mo-Fr 09:00-17:00")
    assert f.check_closed(trip(), days(D0), [open_]) == []
    for kw in (
        {"opening_hours": None},  # unknown
        {"opening_hours": "not valid ###"},  # unparseable -> unknown
        {"opening_hours": "Mo-Fr 09:00-17:00", "planned_arrival": None},  # no time
    ):
        s = stop(0, D0, 0, **{"planned_arrival": time(20), **kw})
        assert f.check_closed(trip(), days(D0), [s]) == []
    s = stop(0, D0, 0, planned_arrival=time(20), opening_hours="Mo-Fr 09:00-17:00")
    assert f.check_closed(trip(start_date=None), days(D0), [s]) == []


def test_closed_uses_day_date() -> None:
    # day 5 of the trip is Saturday: closed even at 10:00
    ids = [uuid.uuid4() for _ in range(6)]
    s = stop(0, ids[5], 0, planned_arrival=time(10), opening_hours="Mo-Fr 09:00-17:00")
    assert codes(f.check_closed(trip(), days(*ids), [s])) == ["closed"]


# no_overnight
def test_no_overnight_positive() -> None:
    stops = [stop(0, D0, 0, kind="sight")]
    out = f.check_no_overnight(days(D0, D1), stops)
    assert codes(out) == ["no_overnight"] and out[0].day_id == D0


def test_no_overnight_negative() -> None:
    sleep = [stop(0, D0, 0, kind="sleep")]
    assert f.check_no_overnight(days(D0, D1), sleep) == []
    # last day needs no overnight; an explicit overnight_stop_id counts
    assert f.check_no_overnight(days(D0), [stop(0, D0, 0, kind="sight")]) == []
    d = [f.DayData(id=D0, position=0, overnight_stop_id=S[0]), f.DayData(id=D1, position=1)]
    assert f.check_no_overnight(d, [stop(0, D0, 0, kind="sight")]) == []


def test_no_overnight_counts_lodging_day() -> None:
    sight = [stop(0, D0, 0, kind="sight")]
    with_lodging = [f.DayData(id=D0, position=0, has_lodging=True), f.DayData(id=D1, position=1)]
    assert f.check_no_overnight(with_lodging, sight) == []
    without = [f.DayData(id=D0, position=0), f.DayData(id=D1, position=1)]
    assert codes(f.check_no_overnight(without, sight)) == ["no_overnight"]
    # the last day is never warned, with or without a lodging
    last = [f.DayData(id=D0, position=0, has_lodging=True), f.DayData(id=D1, position=1)]
    assert f.check_no_overnight(last, []) == []


# ev_range
def test_ev_range_positive() -> None:
    stops = [stop(0, D0, 0), stop(1, D0, 1)]
    out = f.check_ev_range(trip(vehicle_profile="ev", ev_range_km=300), stops, [leg(0, 1, km=350)])
    assert codes(out) == ["ev_range"] and out[0].stop_id == S[1]


def test_ev_range_negative() -> None:
    stops = [stop(0, D0, 0), stop(1, D0, 1)]
    long = [leg(0, 1, km=350)]
    assert (
        f.check_ev_range(trip(vehicle_profile="ev", ev_range_km=300), stops, [leg(0, 1, km=250)])
        == []
    )
    assert f.check_ev_range(trip(vehicle_profile="car", ev_range_km=300), stops, long) == []
    assert f.check_ev_range(trip(vehicle_profile="ev"), stops, long) == []  # range unknown


# budget
def test_budget_positive() -> None:
    stops = [
        stop(0, D0, 0, price_hint_minor=6000, price_hint_currency="EUR"),
        stop(1, D0, 1, price_hint_minor=5000, price_hint_currency="EUR"),
    ]
    t = trip(daily_budget_minor=10000, daily_budget_currency="EUR")
    out = f.check_budget(t, days(D0), stops)
    assert codes(out) == ["budget"] and out[0].day_id == D0


def test_budget_negative_and_extra_costs() -> None:
    stops = [stop(0, D0, 0, price_hint_minor=6000, price_hint_currency="EUR")]
    t = trip(daily_budget_minor=10000, daily_budget_currency="EUR")
    assert f.check_budget(t, days(D0), stops) == []
    assert f.check_budget(trip(), days(D0), stops) == []  # no budget set
    # other currencies are not summed (no FX yet)
    usd = [stop(0, D0, 0, price_hint_minor=99999, price_hint_currency="USD")]
    assert f.check_budget(t, days(D0), usd) == []
    # without a budget currency nothing is compared
    nocur = trip(daily_budget_minor=10000)
    assert f.check_budget(nocur, days(D0), [stop(0, D0, 0, price_hint_minor=99999)]) == []
    # booking/expense costs fed in from outside
    assert codes(f.check_budget(t, days(D0), stops, extra_costs_minor={D0: 5000})) == ["budget"]


# unresolved_place
def test_unresolved_place() -> None:
    bad = stop(0, D0, 0, place_resolved=False)
    out = f.check_unresolved_place([bad, stop(1, D0, 1)])
    assert codes(out) == ["unresolved_place"] and out[0].stop_id == S[0] and out[0].day_id == D0
    assert f.check_unresolved_place([stop(1, D0, 1)]) == []


def test_run_all_orders_by_day() -> None:
    stops = [stop(0, D1, 0, place_resolved=False), stop(1, D0, 0, kind="sight")]
    out = f.run_checks(trip(), days(D0, D1), stops, [])
    assert codes(out) == ["no_overnight", "unresolved_place"]


@pytest.mark.parametrize(
    ("currency", "hint", "budget", "total_text", "budget_text"),
    [
        ("EUR", 6000, 5000, "60.00 EUR", "50.00 EUR"),
        ("JPY", 6000, 5000, "6000 JPY", "5000 JPY"),
        ("VND", 600000, 500000, "600000 VND", "500000 VND"),
        ("KWD", 6000, 5000, "6.000 KWD", "5.000 KWD"),
    ],
)
def test_budget_message_uses_currency_exponent(
    currency: str, hint: int, budget: int, total_text: str, budget_text: str
) -> None:
    stops = [stop(0, D0, 0, price_hint_minor=hint, price_hint_currency=currency)]
    t = trip(daily_budget_minor=budget, daily_budget_currency=currency)
    (issue,) = f.check_budget(t, days(D0), stops)
    assert f"planned at {total_text}," in issue.message
    assert f"budget of {budget_text}." in issue.message


# city trips
def test_city_trip_skips_drive_time_and_ev_range() -> None:
    stops = [stop(0, D0, 0), stop(1, D0, 1)]
    legs = [leg(0, 1, 600, km=500)]
    kw = {"max_drive_minutes_per_day": 480, "vehicle_profile": "ev", "ev_range_km": 100}
    road = f.run_checks(trip(travel_style="road_trip", **kw), days(D0), stops, legs)
    assert {"drive_time_exceeded", "ev_range"} <= set(codes(road))
    city = f.run_checks(trip(travel_style="city_trip", **kw), days(D0), stops, legs)
    assert "drive_time_exceeded" not in codes(city) and "ev_range" not in codes(city)


def test_city_trip_still_flags_overfull_closed_and_weather() -> None:
    from rumbo.integrations.weather import DailyForecast

    stops = [
        stop(0, D0, 0, opening_hours="Mo-Su 00:00-01:00", planned_arrival=time(12, 0)),
        stop(1, D0, 1, duration_minutes=900),
    ]
    fc = DailyForecast(
        date=START,
        temp_max=40,
        temp_min=20,
        precipitation_mm=0,
        precipitation_probability=0,
        wind_gusts_kmh=0,
        weather_code=0,
    )
    out = f.run_checks(trip(travel_style="city_trip"), days(D0), stops, [], forecasts={D0: fc})
    assert {"closed", "day_overfull", "weather"} <= set(codes(out))


# city trip transfers
def test_walk_legs_never_count_as_drive_time() -> None:
    """A transfer between stays has no leg row; even a stray 300 km walk leg adds no time."""
    stops = [stop(0, D0, 0), stop(1, D1, 0)]
    walk = leg(0, 1, minutes=3600, km=300, mode="walk")
    t = trip(travel_style="city_trip")
    assert codes(f.run_checks(t, days(D0, D1), stops, [walk])) == ["no_overnight"]
    assert f.check_drive_time(trip(), days(D0, D1), stops, [walk]) == []
    assert f.check_day_overfull(t, days(D0, D1), stops, [walk]) == []
