from datetime import UTC, date, datetime

from rumbo.planner import feasibility as f
from rumbo.planner import transport as tr

START = date(2026, 11, 9)


def booking(starts_at, ends_at, **kw) -> tr.TransportBooking:  # type: ignore[no-untyped-def]
    base = {
        "id": "b1",
        "kind": "flight",
        "number": "LH720",
        "starts_at": starts_at,
        "ends_at": ends_at,
        "from_name": "Hamburg",
        "to_name": "Beijing",
        "from_zone": "Europe/Berlin",
        "to_zone": "Asia/Shanghai",
    }
    return tr.TransportBooking(**{**base, **kw})


def utc(d: int, h: int, m: int = 0) -> datetime:
    return datetime(2026, 11, d, h, m, tzinfo=UTC)


# HAM 18:40 CET (17:40 UTC) -> PEK 10:55 CST on the next local date (02:55 UTC on the 10th)
OVERNIGHT = booking(utc(9, 17, 40), utc(10, 2, 55))


def test_overnight_flight_covers_the_departure_night() -> None:
    out = tr.transport_windows([OVERNIGHT], START)
    assert set(out) == {0, 1}
    dep, arr = out[0][0], out[1][0]
    assert dep.covers_night and not arr.covers_night
    assert (dep.kind, dep.number, dep.from_name, dep.to_name) == (
        "flight",
        "LH720",
        "Hamburg",
        "Beijing",
    )
    assert dep.departure.replace(tzinfo=None) == datetime(2026, 11, 9, 18, 40)
    assert dep.departure_zone == "Europe/Berlin"
    assert arr.arrival.replace(tzinfo=None) == datetime(2026, 11, 10, 10, 55)
    assert arr.arrival_zone == "Asia/Shanghai"
    assert dep.busy == ((18 * 60 + 40, 24 * 60),)
    assert arr.busy == ((0, 10 * 60 + 55),)


def test_same_day_flight_does_not_cover_the_night() -> None:
    b = booking(utc(9, 8), utc(9, 10), to_zone="Europe/Berlin")
    out = tr.transport_windows([b], START)
    assert set(out) == {0}
    assert not out[0][0].covers_night
    assert out[0][0].busy == ((9 * 60, 11 * 60),)


def test_night_train_covers_the_night() -> None:
    b = booking(
        utc(9, 21, 30), utc(10, 6, 10), kind="train", number="NJ 40490", to_zone="Europe/Berlin"
    )
    out = tr.transport_windows([b], START)
    assert out[0][0].covers_night
    assert tr.overnight_positions(out) == {0}


def test_multi_day_transport_covers_every_night_in_between() -> None:
    b = booking(utc(9, 12), utc(12, 12), kind="ferry", number=None, to_zone="Europe/Berlin")
    out = tr.transport_windows([b], START)
    assert tr.overnight_positions(out) == {0, 1, 2}
    assert out[1][0].busy == ((0, 24 * 60),)


def test_missing_start_date_or_times_give_no_windows() -> None:
    assert tr.transport_windows([OVERNIGHT], None) == {}
    assert tr.transport_windows([booking(None, utc(10, 2))], START) == {}
    assert tr.transport_windows([booking(utc(9, 17), None)], START) == {}


def test_zone_falls_back_to_the_days_first_stop_then_utc() -> None:
    b = booking(utc(9, 17, 40), utc(10, 2, 55), from_zone=None, to_zone=None)
    out = tr.transport_windows([b], START, day_zones={0: "Europe/Berlin", 1: "Asia/Shanghai"})
    assert out[0][0].departure.replace(tzinfo=None) == datetime(2026, 11, 9, 18, 40)
    assert out[1][0].arrival.replace(tzinfo=None) == datetime(2026, 11, 10, 10, 55)
    bare = tr.transport_windows([b], START)
    assert bare[0][0].departure_zone == "UTC"
    assert bare[0][0].departure.replace(tzinfo=None) == datetime(2026, 11, 9, 17, 40)


def test_unknown_zone_name_falls_back_to_utc() -> None:
    out = tr.transport_windows([booking(utc(9, 8), utc(9, 10), from_zone="Nope/Zone")], START)
    assert out[0][0].departure_zone == "UTC"


def test_days_before_the_trip_are_dropped() -> None:
    b = booking(utc(5, 8), utc(10, 12), to_zone="Europe/Berlin")
    out = tr.transport_windows([b], START)
    assert min(out) == 0


# feasibility integration
D0, D1 = f.uuid.UUID(int=100), f.uuid.UUID(int=101)


def test_no_overnight_not_raised_for_the_flight_night() -> None:
    windows = tr.transport_windows([OVERNIGHT], START)
    days = [
        f.DayData(D0, 0, has_overnight_transport=True, transport=tuple(windows[0])),
        f.DayData(D1, 1),
    ]
    assert f.check_no_overnight(days, []) == []


def test_no_overnight_still_raised_for_a_normal_empty_night() -> None:
    days = [f.DayData(D0, 0), f.DayData(D1, 1)]
    assert [i.code for i in f.check_no_overnight(days, [])] == ["no_overnight"]
