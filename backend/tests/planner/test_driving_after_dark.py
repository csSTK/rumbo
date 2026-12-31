"""driving_after_dark: a drive that ends after sunset at the end stop."""

import uuid
from datetime import date, datetime, time, timedelta

from rumbo.planner import feasibility as f
from rumbo.planner.sun import sun_times

D0, D1 = uuid.uuid4(), uuid.uuid4()
A, B = uuid.uuid4(), uuid.uuid4()
START = date(2026, 11, 9)

# Lisbon, Madrid, Munich, Tromso (lat, lon, zone)
LISBON = (38.72, -9.14, "Europe/Lisbon")
MADRID = (40.42, -3.70, "Europe/Madrid")
TROMSO = (69.65, 18.96, "Europe/Oslo")


def _stop(sid: uuid.UUID, day: uuid.UUID, place: tuple[float, float, str], **kw) -> f.StopData:  # type: ignore[no-untyped-def]
    lat, lon, tz = place
    return f.StopData(id=sid, day_id=day, position=0, name=kw.pop("name", "Stop"),
                      lat=lat, lon=lon, timezone=tz, **kw)  # fmt: skip


def _days() -> list[f.DayData]:
    return [f.DayData(id=D0, position=0), f.DayData(id=D1, position=1)]


def _run(
    stops: list[f.StopData],
    legs: list[f.LegData],
    start: date | None = START,
    **trip_kw,  # type: ignore[no-untyped-def]
) -> list[f.Issue]:
    trip = f.TripData(start_date=start, **trip_kw)
    return f.check_driving_after_dark(trip, _days(), stops, legs)


def _drive(minutes: int = 60, mode: str = "drive") -> f.LegData:
    return f.LegData(A, B, mode, 50_000, minutes * 60)


def _sunset(place: tuple[float, float, str], d: date = START):  # type: ignore[no-untyped-def]
    s = sun_times(place[0], place[1], d, place[2]).sunset
    assert s is not None
    return s


def test_arrival_after_sunset_warns_with_params() -> None:
    sunset = _sunset(LISBON)
    arr = time(sunset.hour + 1, 40)
    (i,) = _run([_stop(A, D0, LISBON), _stop(B, D0, LISBON, name="Sintra", planned_arrival=arr)],
                [_drive()])  # fmt: skip
    assert i.code == "driving_after_dark" and i.severity == "warning"
    assert i.day_id == D0 and i.stop_id == B
    minutes = (arr.hour * 60 + arr.minute) - (sunset.hour * 60 + sunset.minute)
    assert i.params == {
        "day": 1,
        "name": "Sintra",
        "arrival": f"{arr:%H:%M}",
        "minutes_after_sunset": minutes,
    }
    assert "Sintra" in i.message and f"{minutes} min after sunset" in i.message


def test_arrival_before_sunset_does_not_warn() -> None:
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=time(12))]
    assert _run(stops, [_drive()]) == []


def test_arrival_exactly_at_sunset_does_not_warn_one_minute_later_does() -> None:
    sunset = _sunset(LISBON)
    at = sunset.time().replace(second=0, microsecond=0)
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=at)]
    assert _run(stops, [_drive()]) == []
    later = time(at.hour, at.minute + 1)
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=later)]
    (i,) = _run(stops, [_drive()])
    assert i.params["minutes_after_sunset"] == 1


def test_planned_arrival_wins_over_departure_plus_drive_time() -> None:
    # departure + 60 min would be after dark, but the planned arrival is at noon
    stops = [
        _stop(A, D0, LISBON, planned_departure=time(20)),
        _stop(B, D0, LISBON, planned_arrival=time(12)),
    ]
    assert _run(stops, [_drive(60)]) == []
    # and the other way round: planned arrival late, departure early
    stops = [
        _stop(A, D0, LISBON, planned_departure=time(8)),
        _stop(B, D0, LISBON, planned_arrival=time(21)),
    ]
    assert len(_run(stops, [_drive(30)])) == 1


def test_departure_plus_drive_time_used_without_planned_arrival() -> None:
    stops = [_stop(A, D0, LISBON, planned_departure=time(16)), _stop(B, D0, LISBON)]
    (i,) = _run(stops, [_drive(180)])
    assert i.params["arrival"] == "19:00"
    assert _run(stops, [_drive(30)]) == []


def test_no_times_no_warning() -> None:
    assert _run([_stop(A, D0, LISBON), _stop(B, D0, LISBON)], [_drive()]) == []


def test_trip_without_start_date_no_warning() -> None:
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=time(23))]
    assert _run(stops, [_drive()], start=None) == []


def test_city_trip_no_warning_in_run_checks() -> None:
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=time(23))]
    days = _days()
    city = f.run_checks(
        f.TripData(start_date=START, travel_style="city_trip"), days, stops, [_drive()]
    )
    road = f.run_checks(
        f.TripData(start_date=START, travel_style="road_trip"), days, stops, [_drive()]
    )
    assert "driving_after_dark" not in [i.code for i in city]
    assert "driving_after_dark" in [i.code for i in road]


def test_walking_leg_no_warning() -> None:
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=time(23))]
    assert _run(stops, [_drive(mode="walk")]) == []


def test_origin_back_leg_no_warning() -> None:
    stops = [_stop(A, D0, LISBON, planned_departure=time(20))]
    back = f.LegData(A, None, "drive", 50_000, 3600, origin_end="end")
    assert _run(stops, [back]) == []


def test_origin_start_leg_uses_planned_arrival_only() -> None:
    start_leg = f.LegData(None, B, "drive", 50_000, 3600, origin_end="start")
    no_time = [_stop(B, D0, LISBON)]
    assert _run(no_time, [start_leg]) == []
    timed = [_stop(B, D0, LISBON, planned_arrival=time(23))]
    assert len(_run(timed, [start_leg])) == 1


def test_end_stop_without_coordinates_or_zone_no_warning() -> None:
    no_pos = f.StopData(
        id=B, day_id=D0, position=1, planned_arrival=time(23), timezone="Europe/Lisbon"
    )
    no_zone = f.StopData(id=B, day_id=D0, position=1, planned_arrival=time(23), lat=38.7, lon=-9.1)
    assert _run([_stop(A, D0, LISBON), no_pos], [_drive()]) == []
    assert _run([_stop(A, D0, LISBON), no_zone], [_drive()]) == []


def test_polar_day_never_warns() -> None:
    summer = date(2026, 6, 21)
    stops = [_stop(A, D0, TROMSO), _stop(B, D0, TROMSO, planned_arrival=time(23, 30))]
    assert _run(stops, [_drive()], start=summer) == []


def test_polar_night_warns_with_polar_night_param() -> None:
    winter = date(2026, 12, 21)
    stops = [_stop(A, D0, TROMSO), _stop(B, D0, TROMSO, name="Tromso", planned_arrival=time(15))]
    (i,) = _run(stops, [_drive()], start=winter)
    assert i.params == {"day": 1, "name": "Tromso", "arrival": "15:00", "polar_night": 1}
    assert "polar night" in i.message


def test_cross_zone_leg_compared_as_instants() -> None:
    # Lisbon 16:00 + 90 min = 17:30 Lisbon = 18:30 Madrid, after the Madrid sunset (~18:05).
    madrid_set = _sunset(MADRID)
    assert time(18, 30) > madrid_set.time() > time(17, 30)
    stops = [_stop(A, D0, LISBON, planned_departure=time(16)), _stop(B, D0, MADRID)]
    (i,) = _run(stops, [_drive(90)])
    assert i.params["arrival"] == "18:30"
    assert i.params["minutes_after_sunset"] == (18 * 60 + 30) - (
        madrid_set.hour * 60 + madrid_set.minute
    )


def test_cross_zone_leg_before_sunset_does_not_warn() -> None:
    # Lisbon 15:00 + 60 min = 16:00 Lisbon = 17:00 Madrid, before the Madrid sunset.
    stops = [_stop(A, D0, LISBON, planned_departure=time(15)), _stop(B, D0, MADRID)]
    assert _run(stops, [_drive(60)]) == []


def test_sunset_is_taken_at_the_end_stop_not_the_from_stop() -> None:
    # Tromso in late September sets much earlier than Lisbon at the same clock arrival.
    d = date(2026, 11, 9)
    tromso_set = _sunset(TROMSO, d)
    lisbon_set = _sunset(LISBON, d)
    arr = time(lisbon_set.hour - 1, 0)  # before Lisbon sunset
    assert arr > tromso_set.time()  # but after Tromso sunset
    # end stop in Tromso, from stop in Lisbon: warns (end stop's sun)
    stops = [_stop(A, D0, LISBON), _stop(B, D0, TROMSO, planned_arrival=arr)]
    assert len(_run(stops, [_drive()], start=d)) == 1
    # end stop in Lisbon, from stop in Tromso: no warning
    stops = [_stop(A, D0, TROMSO), _stop(B, D0, LISBON, planned_arrival=arr)]
    assert _run(stops, [_drive()], start=d) == []


def test_issue_lands_on_the_end_stops_day_number() -> None:
    stops = [_stop(A, D0, LISBON), _stop(B, D1, LISBON, planned_arrival=time(23))]
    (i,) = _run(stops, [_drive()])
    assert i.day_id == D1 and i.params["day"] == 2


def test_arrival_after_midnight_before_sunrise_warns_from_previous_sunset() -> None:
    prev_sunset = _sunset(LISBON, START - timedelta(days=1))
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=time(0, 30))]
    (i,) = _run(stops, [_drive()])
    arrival = datetime.combine(START, time(0, 30), tzinfo=prev_sunset.tzinfo)
    expected = int((arrival - prev_sunset).total_seconds() // 60)
    assert expected > 0
    assert i.params["minutes_after_sunset"] == expected
    assert i.params["arrival"] == "00:30"


def test_departure_plus_drive_crossing_midnight_warns() -> None:
    # 20:00 plus 4.5 h of driving arrives at 00:30 the next day, still dark
    stops = [
        _stop(A, D0, LISBON, planned_departure=time(20)),
        _stop(B, D1, LISBON),
    ]
    (i,) = _run(stops, [_drive(270)])
    assert i.params["arrival"] == "00:30"
    assert i.params["minutes_after_sunset"] > 0


def test_arrival_after_sunrise_does_not_warn() -> None:
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=time(11))]
    assert _run(stops, [_drive()]) == []
    rise = sun_times(*LISBON[:2], START, LISBON[2]).sunrise
    assert rise is not None
    at = time(rise.hour, rise.minute + 1)
    stops = [_stop(A, D0, LISBON), _stop(B, D0, LISBON, planned_arrival=at)]
    assert _run(stops, [_drive()]) == []
