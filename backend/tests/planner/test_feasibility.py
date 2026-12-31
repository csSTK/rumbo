import uuid
from datetime import date, datetime, time

import pytest

from rumbo.planner import feasibility as f
from rumbo.planner.opening_hours import opening_state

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


def test_city_trip_transfer_pair_raises_no_walking_time_warning() -> None:
    """A pair over 20 km on a city trip has no leg: no drive/overfull warning from walking time."""
    stops = [stop(0, D0, 0), stop(1, D0, 1)]
    t = trip(travel_style="city_trip")
    out = f.run_checks(t, days(D0), stops, [])
    assert not {"drive_time_exceeded", "day_overfull", "ev_range"} & set(codes(out))


# unpaved_road / ferry_on_leg
def _road_leg(a: int, b: int, mode: str = "drive", **kw) -> f.LegData:  # type: ignore[no-untyped-def]
    return f.LegData(S[a], S[b], mode, 50_000, 3600, **kw)


def _road_stops() -> list[f.StopData]:
    return [stop(0, D0, 0, name="Camp"), stop(1, D0, 1, name="Pass")]


def test_unpaved_road_warns_with_km() -> None:
    out = f.check_leg_hazards(trip(), days(D0), _road_stops(), [_road_leg(0, 1, unpaved_m=1500)])
    assert codes(out) == ["unpaved_road"]
    assert out[0].severity == "warning" and out[0].day_id == D0 and out[0].stop_id == S[1]
    assert out[0].params == {"day": 1, "from": "Camp", "to": "Pass", "km": 1.5}


@pytest.mark.parametrize("unpaved", [1000, 0, None])
def test_unpaved_road_not_at_threshold_or_unknown(unpaved: int | None) -> None:
    legs = [_road_leg(0, 1, unpaved_m=unpaved)]
    assert f.check_leg_hazards(trip(), days(D0), _road_stops(), legs) == []


def test_ferry_on_leg_warns() -> None:
    out = f.check_leg_hazards(trip(), days(D0), _road_stops(), [_road_leg(0, 1, has_ferry=True)])
    assert codes(out) == ["ferry_on_leg"]
    assert out[0].params == {"day": 1, "from": "Camp", "to": "Pass"}
    assert "ferry" in out[0].message.lower()


@pytest.mark.parametrize("ferry", [False, None])
def test_ferry_on_leg_not_without_ferry(ferry: bool | None) -> None:
    legs = [_road_leg(0, 1, has_ferry=ferry)]
    assert f.check_leg_hazards(trip(), days(D0), _road_stops(), legs) == []


def test_origin_legs_are_checked() -> None:
    legs = [
        f.LegData(None, S[0], "drive", 1000, 60, "start", unpaved_m=2000),
        f.LegData(S[1], None, "drive", 1000, 60, "end", has_ferry=True),
    ]
    out = f.check_leg_hazards(trip(), days(D0), _road_stops(), legs)
    assert codes(out) == ["unpaved_road", "ferry_on_leg"]
    assert out[0].params == {"day": 1, "from": "", "to": "Camp", "origin_end": "start", "km": 2.0}
    assert out[1].params == {"day": 1, "from": "Pass", "to": "", "origin_end": "end"}


def test_hazards_skip_walk_legs_and_city_trips() -> None:
    walk = [_road_leg(0, 1, "walk", unpaved_m=5000, has_ferry=True)]
    assert f.run_checks(trip(), days(D0), _road_stops(), walk) == []
    drive = [_road_leg(0, 1, unpaved_m=5000, has_ferry=True)]
    city = f.run_checks(trip(travel_style="city_trip"), days(D0), _road_stops(), drive)
    assert not {"unpaved_road", "ferry_on_leg"} & set(codes(city))
    road = f.run_checks(trip(), days(D0), _road_stops(), drive)
    assert {"unpaved_road", "ferry_on_leg"} <= set(codes(road))


# public holidays (PH) in opening hours
PH_RULE = "Mo-Su 09:00-18:00; PH off"


def _ph_stop(expr: str = PH_RULE, arrival: time = time(11)) -> list[f.StopData]:
    return [stop(0, D0, 0, planned_arrival=arrival, opening_hours=expr)]


def test_closed_on_a_stored_holiday_with_ph_rule() -> None:
    out = f.check_closed(trip(), days(D0), _ph_stop(), holidays={D0: True})
    assert codes(out) == ["closed"] and out[0].stop_id == S[0]


def test_not_closed_on_a_normal_weekday_with_ph_rule() -> None:
    assert f.check_closed(trip(), days(D0), _ph_stop(), holidays={D0: False}) == []
    assert f.check_closed(trip(), days(D0), _ph_stop(), holidays={}) == []
    assert f.check_closed(trip(), days(D0), _ph_stop()) == []


def test_holiday_without_ph_rule_does_not_close() -> None:
    stops = _ph_stop("Mo-Su 09:00-18:00")
    assert f.check_closed(trip(), days(D0), stops, holidays={D0: True}) == []


def test_holiday_of_another_day_does_not_close() -> None:
    # the flag is per day: D1 is a holiday (its own country), D0 is not
    stops = [
        stop(0, D0, 0, planned_arrival=time(11), opening_hours=PH_RULE),
        stop(1, D1, 0, planned_arrival=time(11), opening_hours=PH_RULE),
    ]
    out = f.check_closed(trip(), days(D0, D1), stops, holidays={D1: True})
    assert [i.stop_id for i in out] == [S[1]]


def test_ph_rule_with_later_rule_wins_semantics() -> None:
    # PH opens late: open at 11:00 on a holiday, closed at 08:00
    expr = "Mo-Su 09:00-18:00; PH 10:00-12:00"
    h = {D0: True}
    assert f.check_closed(trip(), days(D0), _ph_stop(expr, time(11)), holidays=h) == []
    assert codes(f.check_closed(trip(), days(D0), _ph_stop(expr, time(15)), holidays=h)) == [
        "closed"
    ]
    # a normal day keeps the regular hours
    assert f.check_closed(trip(), days(D0), _ph_stop(expr, time(15)), holidays={D0: False}) == []


def test_ph_in_a_weekday_list() -> None:
    expr = "Su,PH 10:00-12:00"  # START is a Monday
    assert f.check_closed(trip(), days(D0), _ph_stop(expr), holidays={D0: True}) == []
    assert codes(f.check_closed(trip(), days(D0), _ph_stop(expr), holidays={D0: False})) == [
        "closed"
    ]


def test_ph_never_matches_by_itself_without_a_flag() -> None:
    # no library holiday calendar: 'PH 10:00-12:00' is closed on a Monday that is not flagged
    expr = "PH 10:00-12:00"
    assert codes(f.check_closed(trip(), days(D0), _ph_stop(expr))) == ["closed"]
    assert f.check_closed(trip(), days(D0), _ph_stop(expr), holidays={D0: True}) == []


def test_ph_with_offset_is_unknown() -> None:
    expr = "Mo-Su 09:00-18:00; PH +1 day off"
    assert f.check_closed(trip(), days(D0), _ph_stop(expr), holidays={D0: True}) == []


def test_ph_inside_a_comment_is_left_alone() -> None:
    expr = 'Mo-Su 09:00-18:00 "closed on PH"'
    assert f.check_closed(trip(), days(D0), _ph_stop(expr), holidays={D0: True}) == []


def test_run_checks_passes_holidays_to_closed() -> None:
    out = f.run_checks(trip(), days(D0), _ph_stop(), [], holidays={D0: True})
    assert "closed" in codes(out)
    assert "closed" not in codes(f.run_checks(trip(), days(D0), _ph_stop(), []))


def test_closed_on_a_named_holiday_carries_the_holiday_param_and_text() -> None:
    out = f.check_closed(trip(), days(D0), _ph_stop(), holidays={D0: "Tag der Arbeit"})
    assert codes(out) == ["closed"]
    assert out[0].params["holiday"] == "Tag der Arbeit"
    assert "(Tag der Arbeit)" in out[0].message and " at " not in out[0].message


def test_closed_on_an_unnamed_holiday_keeps_the_plain_text() -> None:
    out = f.check_closed(trip(), days(D0), _ph_stop(), holidays={D0: True})
    assert "holiday" not in out[0].params and " at 11:00," in out[0].message


def test_closed_by_a_weekly_rule_on_a_holiday_has_no_holiday_param() -> None:
    # closed on Mondays anyway (START is a Monday): not the PH rule's doing
    stops = _ph_stop("Tu-Su 09:00-18:00; PH off")
    out = f.check_closed(trip(), days(D0), stops, holidays={D0: "Tag der Arbeit"})
    assert codes(out) == ["closed"] and "holiday" not in out[0].params


@pytest.mark.parametrize(
    ("expression", "day", "holiday", "expected"),
    [
        ("Mo-Su 10:00-18:00", date(2026, 4, 30), False, "open"),
        ("Mo 10:00-18:00", date(2026, 4, 30), False, "closed"),
        ("Mo-Su 10:00-18:00; PH off", date(2026, 4, 30), False, "open"),
        ("Mo-Su 10:00-18:00; PH off", date(2026, 5, 1), True, "closed"),
        ("Mo-Su 10:00-18:00; PH +1 day off", date(2026, 5, 1), True, "unknown"),
        ("Fr 10:00-12:00 unknown", date(2026, 5, 1), False, "unknown"),
        ("not hours at all", date(2026, 5, 1), False, "unknown"),
    ],
)
def test_opening_state_covers_the_whole_day(
    expression: str, day: date, holiday: bool, expected: str
) -> None:
    assert opening_state(expression, day, holiday) == expected


# closes_during_visit / closed_all_day
HOURS = "Mo-Su 10:00-17:00"


def _visit(expr: str | None = HOURS, **kw) -> list[f.StopData]:  # type: ignore[no-untyped-def]
    return [stop(0, D0, 0, opening_hours=expr, **kw)]


def test_closes_during_visit_with_planned_departure() -> None:
    stops = _visit(planned_arrival=time(16, 30), planned_departure=time(18), name="Museum")
    out = f.check_closes_during_visit(trip(), days(D0), stops)
    assert codes(out) == ["closes_during_visit"] and out[0].severity == "warning"
    assert out[0].stop_id == S[0] and out[0].day_id == D0
    assert out[0].params == {"day": 1, "name": "Museum", "time": "16:30", "closes": "17:00"}
    assert f.check_closed(trip(), days(D0), stops) == []
    assert codes(f.run_checks(trip(), days(D0), stops, [])).count("closes_during_visit") == 1
    assert "closed" not in codes(f.run_checks(trip(), days(D0), stops, []))


def test_closes_during_visit_with_duration() -> None:
    stops = _visit(planned_arrival=time(16, 30), duration_minutes=90)
    out = f.check_closes_during_visit(trip(), days(D0), stops)
    assert codes(out) == ["closes_during_visit"] and out[0].params["closes"] == "17:00"


def test_zero_duration_falls_back_to_planned_departure() -> None:
    stops = _visit(planned_arrival=time(16, 30), planned_departure=time(18), duration_minutes=0)
    out = f.check_closes_during_visit(trip(), days(D0), stops)
    assert codes(out) == ["closes_during_visit"] and out[0].params["closes"] == "17:00"


def test_zero_duration_without_departure_gives_nothing() -> None:
    stops = _visit(planned_arrival=time(16, 30), duration_minutes=0)
    assert f.check_closes_during_visit(trip(), days(D0), stops) == []


def test_duration_wins_over_planned_departure() -> None:
    stops = _visit(planned_arrival=time(16), planned_departure=time(18), duration_minutes=30)
    assert f.check_closes_during_visit(trip(), days(D0), stops) == []


def test_visit_ending_exactly_at_closing_gives_nothing() -> None:
    stops = _visit(planned_arrival=time(16), planned_departure=time(17))
    assert f.check_closes_during_visit(trip(), days(D0), stops) == []
    stops = _visit(planned_arrival=time(16), duration_minutes=60)
    assert f.check_closes_during_visit(trip(), days(D0), stops) == []


def test_arrival_after_closing_gives_closed_only() -> None:
    stops = _visit(planned_arrival=time(17, 30), planned_departure=time(18, 30))
    assert f.check_closes_during_visit(trip(), days(D0), stops) == []
    assert codes(f.run_checks(trip(), days(D0), stops, [])) == ["closed"]


def test_no_visit_end_or_start_date_gives_no_closes_during_visit() -> None:
    assert f.check_closes_during_visit(trip(), days(D0), _visit(planned_arrival=time(16, 30))) == []
    no_end = _visit(planned_arrival=time(16, 30), planned_departure=time(16, 30))
    assert f.check_closes_during_visit(trip(), days(D0), no_end) == []
    s = _visit(planned_arrival=time(16, 30), duration_minutes=90)
    assert f.check_closes_during_visit(trip(start_date=None), days(D0), s) == []


def test_closes_during_visit_uses_the_open_interval_of_the_arrival() -> None:
    expr = "Mo-Su 09:00-12:00,14:00-18:00"
    lunch = _visit(expr, planned_arrival=time(11), planned_departure=time(13))
    assert [i.params["closes"] for i in f.check_closes_during_visit(trip(), days(D0), lunch)] == [
        "12:00"
    ]
    fine = _visit(expr, planned_arrival=time(14, 30), planned_departure=time(17))
    assert f.check_closes_during_visit(trip(), days(D0), fine) == []


def test_closes_during_visit_ignores_always_open_and_past_midnight() -> None:
    always = _visit("24/7", planned_arrival=time(22), duration_minutes=300)
    assert f.check_closes_during_visit(trip(), days(D0), always) == []
    late = _visit("Mo-Su 18:00-02:00", planned_arrival=time(23), duration_minutes=180)
    assert f.check_closes_during_visit(trip(), days(D0), late) == []


def test_closes_during_visit_on_a_holiday_uses_the_ph_rule() -> None:
    expr = "Mo-Su 09:00-18:00; PH 10:00-14:00"
    s = _visit(expr, planned_arrival=time(13), planned_departure=time(15))
    assert f.check_closes_during_visit(trip(), days(D0), s) == []
    out = f.check_closes_during_visit(trip(), days(D0), s, holidays={D0: "Neujahr"})
    assert out[0].params["closes"] == "14:00"


def test_closed_all_day_on_a_closed_weekday_only() -> None:
    expr = "Mo off; Tu-Su 10:00-18:00"
    s = _visit(expr, name="Museum")
    out = f.check_closed_all_day(trip(), days(D0), s)  # START is a Monday
    assert codes(out) == ["closed_all_day"] and out[0].severity == "warning"
    assert out[0].stop_id == S[0] and out[0].day_id == D0
    assert out[0].params == {"day": 1, "name": "Museum", "date": "2026-11-09"}
    assert "Museum" in out[0].message
    assert f.check_closed_all_day(trip(), days(D0, D1), [stop(0, D1, 0, opening_hours=expr)]) == []


def test_closed_all_day_skips_timed_stops_and_missing_start_date() -> None:
    expr = "Mo off; Tu-Su 10:00-18:00"
    timed = _visit(expr, planned_arrival=time(11))
    assert f.check_closed_all_day(trip(), days(D0), timed) == []
    assert f.check_closed_all_day(trip(start_date=None), days(D0), _visit(expr)) == []
    assert f.run_checks(trip(start_date=None), days(D0), _visit(expr), []) == []


def test_closed_all_day_on_a_holiday_with_ph_off() -> None:
    expr = "Mo-Su 09:00-18:00; PH off"
    s = _visit(expr, name="Museum")
    out = f.check_closed_all_day(trip(), days(D0), s, holidays={D0: "Neujahr"})
    assert codes(out) == ["closed_all_day"]
    assert out[0].params == {
        "day": 1, "name": "Museum", "date": "2026-11-09", "holiday": "Neujahr",
    }  # fmt: skip
    assert "Neujahr" in out[0].message
    assert f.check_closed_all_day(trip(), days(D0), s) == []
    assert f.check_closed_all_day(trip(), days(D0), s, holidays={D0: False}) == []
    nameless = f.check_closed_all_day(trip(), days(D0), s, holidays={D0: True})
    assert codes(nameless) == ["closed_all_day"] and "holiday" not in nameless[0].params


def test_closed_all_day_on_a_plain_closure_on_a_holiday_has_no_holiday_param() -> None:
    s = _visit("Tu-Su 10:00-18:00")
    out = f.check_closed_all_day(trip(), days(D0), s, holidays={D0: "Neujahr"})
    assert codes(out) == ["closed_all_day"] and "holiday" not in out[0].params


@pytest.mark.parametrize("expr", [None, "", "   ", "not valid ###", "Mo-Su 10:00-"])
def test_unknown_or_unparseable_hours_never_warn(expr: str | None) -> None:
    for kw in ({}, {"planned_arrival": time(16, 30), "planned_departure": time(18)}):
        s = _visit(expr, **kw)
        assert f.check_closes_during_visit(trip(), days(D0), s) == []
        assert f.check_closed_all_day(trip(), days(D0), s) == []
        assert f.check_closed(trip(), days(D0), s) == []
        assert f.run_checks(trip(), days(D0), s, []) == []


def test_run_checks_reports_the_new_codes() -> None:
    s = [
        stop(0, D0, 0, opening_hours=HOURS, planned_arrival=time(16, 30), duration_minutes=90),
        stop(1, D1, 0, opening_hours="Tu-Su 10:00-18:00"),
    ]
    opening = {"closed", "closes_during_visit", "closed_all_day"}
    out = f.run_checks(trip(), days(D0, D1), s, [])
    assert [c for c in codes(out) if c in opening] == ["closes_during_visit"]
    out = f.run_checks(trip(), days(D1, D0), s, [])  # D1 is now Monday, closed all day
    assert {c for c in codes(out) if c in opening} == {"closes_during_visit", "closed_all_day"}


def test_closes_during_visit_when_the_visit_runs_past_midnight() -> None:
    s = _visit("Mo-Su 09:00-22:00", planned_arrival=time(21), duration_minutes=300)
    out = f.check_closes_during_visit(trip(), days(D0), s)
    assert codes(out) == ["closes_during_visit"] and out[0].params["closes"] == "22:00"


# wording: OSM hours are often old, so a closure is possible, never certain (rumbo-p6k6.2)


def test_closed_is_a_warning_not_an_error() -> None:
    s = [stop(0, D0, 0, planned_arrival=time(20), opening_hours="Mo-Fr 09:00-17:00")]
    assert f.check_closed(trip(), days(D0), s)[0].severity == "warning"


@pytest.mark.parametrize(
    ("check", "stops", "holidays", "expected"),
    [
        (
            f.check_closed,
            _visit("Tu-Su 10:00-18:00", name="Museum", planned_arrival=time(11)),
            None,
            "Museum may be closed on Mon 09 Nov at 11:00, according to OpenStreetMap.",
        ),
        (
            f.check_closed,
            _visit("Mo-Su 10:00-18:00; PH off", name="Museum", planned_arrival=time(11)),
            {D0: "Neujahr"},
            "Museum may be closed on Mon 09 Nov (Neujahr), according to OpenStreetMap.",
        ),
        (
            f.check_closed_all_day,
            _visit("Tu-Su 10:00-18:00", name="Museum"),
            None,
            "Museum may be closed all day on Mon 09 Nov, according to OpenStreetMap.",
        ),
        (
            f.check_closed_all_day,
            _visit("Mo-Su 10:00-18:00; PH off", name="Museum"),
            {D0: "Neujahr"},
            "Museum may be closed all day on Mon 09 Nov (Neujahr), according to OpenStreetMap.",
        ),
        (
            f.check_closes_during_visit,
            _visit(
                "Mo-Su 10:00-17:00",
                name="Museum",
                planned_arrival=time(16, 30),
                duration_minutes=60,
            ),
            None,
            "Museum may close at 17:00, before the visit ends on Mon 09 Nov, "
            "according to OpenStreetMap.",
        ),
    ],
)
def test_opening_hours_messages_name_openstreetmap_and_are_hedged(  # type: ignore[no-untyped-def]
    check, stops, holidays, expected
) -> None:
    out = check(trip(), days(D0), stops, holidays=holidays)
    assert [i.message for i in out] == [expected]


# --- "it's open" confirmation (stops.hours_confirmed_for) ------------------------------------


@pytest.mark.parametrize(
    ("check", "rule", "kw"),
    [
        (f.check_closed, "Mo-Su 12:00-18:00", {"planned_arrival": time(9, 0)}),
        (
            f.check_closes_during_visit,
            "Mo-Su 09:00-17:00",
            {"planned_arrival": time(16, 30), "duration_minutes": 60},
        ),
        (f.check_closed_all_day, "Tu-Su 09:00-17:00", {}),
    ],
)
def test_confirmed_stop_is_skipped_only_for_its_own_date(check, rule, kw) -> None:  # type: ignore[no-untyped-def]
    def issues(confirmed: date | None) -> list[str]:
        s = stop(0, D0, 0, opening_hours=rule, hours_confirmed_for=confirmed, **kw)
        return codes(check(trip(), days(D0), [s]))

    assert len(issues(None)) == 1
    assert len(issues(date(2026, 11, 10))) == 1  # confirmed for another date
    assert issues(START) == []


def test_confirmation_leaves_other_warnings_and_other_stops() -> None:
    rule = "Mo-Su 12:00-18:00"
    stops = [
        stop(i, D0, i, opening_hours=rule, planned_arrival=time(9, 0), hours_confirmed_for=c)
        for i, c in enumerate([START, None])
    ]
    found = f.run_checks(trip(), days(D0, D1), stops, [])
    assert [i.stop_id for i in found if i.code == "closed"] == [S[1]]
    assert "no_overnight" in codes(found)


def test_zero_duration_uses_planned_span_in_day_overfull() -> None:
    long = [stop(0, D0, 0, duration_minutes=0, planned_arrival=time(6), planned_departure=time(23))]
    assert codes(f.check_day_overfull(trip(), days(D0), long, [])) == ["day_overfull"]
    no_times = [stop(0, D0, 0, duration_minutes=0)]
    assert f.check_day_overfull(trip(), days(D0), no_times, []) == []


def test_departure_before_arrival_counts_across_midnight() -> None:
    s = stop(0, D0, 0, duration_minutes=0, planned_arrival=time(22), planned_departure=time(1))
    assert f._stop_minutes(s) == 180
    arrival = datetime(2026, 11, 9, 22)
    assert f._visit_end(s, arrival) == datetime(2026, 11, 10, 1)


def test_visit_end_never_passes_planned_departure() -> None:
    arrival = datetime(2026, 11, 9, 16, 30)
    s = stop(
        0, D0, 0, duration_minutes=240, planned_arrival=time(16, 30), planned_departure=time(18)
    )
    assert f._visit_end(s, arrival) == datetime(2026, 11, 9, 18)
    zero = stop(0, D0, 0, duration_minutes=0, planned_departure=time(18))
    assert f._visit_end(zero, arrival) == datetime(2026, 11, 9, 18)
    assert f._visit_end(stop(0, D0, 0, duration_minutes=0), arrival) is None
