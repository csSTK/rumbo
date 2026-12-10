from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from rumbo.notifications.reminders import (
    booking_due_times,
    check_out_date,
    check_out_window,
    display_time,
    is_due,
    zone_or_utc,
)

START = datetime(2026, 6, 10, 12, 0, tzinfo=UTC)


@pytest.mark.parametrize(
    ("kind", "buffer"),
    [
        ("flight", timedelta(hours=2)),
        ("train", timedelta(minutes=30)),
        ("bus", timedelta(minutes=30)),
        ("ferry", timedelta(hours=1)),
    ],
)
def test_time_to_leave_buffer_per_type(kind: str, buffer: timedelta) -> None:
    due = dict(booking_due_times(kind, START))
    assert due["time_to_leave"] == START - buffer


@pytest.mark.parametrize(
    ("kind", "has"), [("flight", True), ("train", True), ("bus", False), ("ferry", False)]
)
def test_check_in_only_for_flight_and_train_a_day_before(kind: str, has: bool) -> None:
    due = dict(booking_due_times(kind, START))
    assert ("check_in" in due) is has
    if has:
        assert due["check_in"] == START - timedelta(hours=24)


def test_other_types_have_no_reminders() -> None:
    assert booking_due_times("hotel", START) == []


def test_is_due_is_inclusive_at_due_and_exclusive_at_end() -> None:
    due = START - timedelta(hours=2)
    assert not is_due(due, START, due - timedelta(minutes=1))
    assert is_due(due, START, due)
    assert not is_due(due, START, START)


def test_check_out_date_is_the_day_after_the_last_day() -> None:
    assert check_out_date(date(2026, 6, 10), 0) == date(2026, 6, 11)
    assert check_out_date(date(2026, 6, 10), 2) == date(2026, 6, 13)


def test_check_out_window_in_tokyo_is_08_to_12_local() -> None:
    start, end = check_out_window(date(2026, 6, 11), ZoneInfo("Asia/Tokyo"))
    assert start == datetime(2026, 6, 10, 23, 0, tzinfo=UTC)
    assert end == datetime(2026, 6, 11, 3, 0, tzinfo=UTC)


def test_check_out_window_on_lisbon_dst_change_day() -> None:
    start, end = check_out_window(date(2026, 3, 29), ZoneInfo("Europe/Lisbon"))
    assert start == datetime(2026, 3, 29, 7, 0, tzinfo=UTC)
    assert end == datetime(2026, 3, 29, 11, 0, tzinfo=UTC)


def test_display_time_prefers_booking_zone_then_place_zone_then_utc() -> None:
    assert display_time(START, "Asia/Tokyo", "Europe/Lisbon") == "21:00"
    assert display_time(START, None, "Europe/Lisbon") == "13:00"
    assert display_time(START, None, None) == "12:00"
    assert display_time(START, "Not/AZone", None) == "12:00"


def test_zone_or_utc_falls_back() -> None:
    assert zone_or_utc("Nope/Nope") == ZoneInfo("UTC")
