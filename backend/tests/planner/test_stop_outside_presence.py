import uuid
from datetime import UTC, date, datetime, time

from rumbo.planner import feasibility as f
from rumbo.planner import transport as tr

START = date(2026, 11, 9)
D = [uuid.uuid4(), uuid.uuid4()]
TRIP = f.TripData(start_date=START)


def _flight(
    starts: datetime, ends: datetime, to_zone: str = "Asia/Shanghai"
) -> tr.TransportBooking:
    return tr.TransportBooking(
        id="b1",
        kind="flight",
        number="LH720",
        starts_at=starts,
        ends_at=ends,
        from_zone="Europe/Berlin",
        to_zone=to_zone,
    )


def _days(*bookings: tr.TransportBooking) -> list[f.DayData]:
    windows = tr.transport_windows(bookings, START)
    return [f.DayData(id=D[i], position=i, transport=tuple(windows.get(i, []))) for i in range(2)]


def _stop(day: int, **kw) -> f.StopData:  # type: ignore[no-untyped-def]
    return f.StopData(id=uuid.uuid4(), day_id=D[day], position=0, name="Temple", **kw)


# HAM 18:40 CET on the 9th -> PEK 10:55 CST on the 10th
NIGHT = _flight(
    datetime(2026, 11, 9, 17, 40, tzinfo=UTC), datetime(2026, 11, 10, 2, 55, tzinfo=UTC)
)


def _codes(issues: list[f.Issue]) -> list[str]:
    return [i.code for i in issues if i.code == "stop_outside_presence"]


def test_warns_for_stop_before_arrival() -> None:
    s = _stop(1, planned_arrival=time(9, 0))
    (issue,) = f.check_stop_outside_presence(TRIP, _days(NIGHT), [s])
    assert issue.severity == "warning" and issue.stop_id == s.id and issue.day_id == D[1]
    assert issue.params == {
        "day": 2,
        "name": "Temple",
        "time": "09:00",
        "kind": "flight",
        "number": "LH720",
        "boundary": "arrival",
        "transport_time": "10:55",
    }


def test_no_warning_for_stop_after_arrival() -> None:
    assert (
        f.check_stop_outside_presence(TRIP, _days(NIGHT), [_stop(1, planned_arrival=time(12))])
        == []
    )


def test_warns_for_stop_after_departure() -> None:
    s = _stop(0, planned_arrival=time(19, 0), planned_departure=time(20, 0))
    (issue,) = f.check_stop_outside_presence(TRIP, _days(NIGHT), [s])
    assert issue.params["boundary"] == "departure" and issue.params["transport_time"] == "18:40"


def test_no_warning_for_stop_before_departure() -> None:
    s = _stop(0, planned_arrival=time(14), planned_departure=time(16))
    assert f.check_stop_outside_presence(TRIP, _days(NIGHT), [s]) == []


def test_no_warning_without_transport_or_start_date() -> None:
    s = _stop(1, planned_arrival=time(9))
    assert f.check_stop_outside_presence(TRIP, _days(), [s]) == []
    assert f.check_stop_outside_presence(f.TripData(), _days(NIGHT), [s]) == []


def test_run_checks_includes_the_code() -> None:
    s = _stop(1, planned_arrival=time(9, 0))
    assert _codes(f.run_checks(TRIP, _days(NIGHT), [s], [])) == ["stop_outside_presence"]


def test_day_overfull_subtracts_a_long_flight() -> None:
    # 10 h flight 08:00-18:00 local on day 0, 6 h of stops: 6 > 14 - 10
    flight = _flight(
        datetime(2026, 11, 9, 7, 0, tzinfo=UTC),
        datetime(2026, 11, 9, 17, 0, tzinfo=UTC),
        "Europe/Berlin",
    )
    days = _days(flight)
    stop = _stop(0, duration_minutes=360)
    (issue,) = f.check_day_overfull(TRIP, days, [stop], [])
    assert issue.code == "day_overfull" and issue.params["transport_hours"] == 10.0
    assert issue.params["window_hours"] == 14


def test_day_overfull_unchanged_without_transport() -> None:
    assert f.check_day_overfull(TRIP, _days(), [_stop(0, duration_minutes=360)], []) == []
    (issue,) = f.check_day_overfull(TRIP, _days(), [_stop(0, duration_minutes=900)], [])
    assert "transport_hours" not in issue.params


# 08:00-10:00 CET on the 9th, same local day
SAME_DAY = _flight(
    datetime(2026, 11, 9, 7, 0, tzinfo=UTC),
    datetime(2026, 11, 9, 9, 0, tzinfo=UTC),
    "Europe/Berlin",
)


def test_same_day_transport_no_warning_for_stop_after_arrival() -> None:
    s = _stop(0, planned_arrival=time(12))
    assert f.check_stop_outside_presence(TRIP, _days(SAME_DAY), [s]) == []


def test_same_day_transport_no_warning_for_stop_before_departure() -> None:
    s = _stop(0, planned_arrival=time(6, 30), planned_departure=time(7, 30))
    assert f.check_stop_outside_presence(TRIP, _days(SAME_DAY), [s]) == []


def test_same_day_transport_warns_for_stop_during_the_trip() -> None:
    s = _stop(0, planned_arrival=time(9, 0))
    (issue,) = f.check_stop_outside_presence(TRIP, _days(SAME_DAY), [s])
    assert issue.params["boundary"] == "during" and issue.params["time"] == "09:00"


def test_stop_ending_after_midnight_overlaps_a_late_same_day_transport() -> None:
    # 23:00-23:30 CET train; the stop runs 22:00 until 01:00 the next day
    short = _flight(
        datetime(2026, 11, 9, 22, 0, tzinfo=UTC),
        datetime(2026, 11, 9, 22, 30, tzinfo=UTC),
        "Europe/Berlin",
    )
    s = _stop(0, planned_arrival=time(22, 0), planned_departure=time(1, 0))
    (issue,) = f.check_stop_outside_presence(TRIP, _days(short), [s])
    assert issue.params["boundary"] == "during"


def test_stop_ending_after_midnight_is_after_a_night_departure() -> None:
    # NIGHT departs 18:40 on the 9th; a stop 17:00-01:00 leaves after it
    s = _stop(0, planned_arrival=time(17, 0), planned_departure=time(1, 0))
    (issue,) = f.check_stop_outside_presence(TRIP, _days(NIGHT), [s])
    assert issue.params["boundary"] == "departure"
