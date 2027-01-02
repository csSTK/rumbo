import uuid
from datetime import time

from rumbo.planner.schedule import (
    DEFAULT_DURATION_MINUTES,
    ScheduleLeg,
    ScheduleStop,
    compute_schedule,
)

START = time(8, 0)


def _stop(kind: str = "other", **kw) -> ScheduleStop:  # type: ignore[no-untyped-def]
    return ScheduleStop(id=uuid.uuid4(), kind=kind, **kw)


def _leg(a: ScheduleStop, b: ScheduleStop, minutes: int) -> ScheduleLeg:
    return ScheduleLeg(a.id, b.id, "drive", minutes * 60)


def test_first_stop_starts_at_day_start_and_legs_chain() -> None:
    a, b = _stop(duration_minutes=60), _stop(duration_minutes=30)
    out = compute_schedule(START, [a, b], [_leg(a, b, 90)])
    assert (out[0].arrival, out[0].departure) == (time(8, 0), time(9, 0))
    assert (out[1].arrival, out[1].departure) == (time(10, 30), time(11, 0))
    assert all(not s.unknown for s in out)


def test_fixed_times_are_respected() -> None:
    a = _stop(duration_minutes=60)
    b = _stop(planned_arrival=time(13, 0), duration_minutes=30)
    c = _stop(planned_departure=time(18, 0), duration_minutes=10)
    out = compute_schedule(START, [a, b, c], [_leg(a, b, 30), _leg(b, c, 30)])
    assert out[1].arrival == time(13, 0) and out[1].arrival_fixed
    assert out[1].departure == time(13, 30)
    assert out[2].arrival == time(14, 0) and not out[2].arrival_fixed
    assert out[2].departure == time(18, 0) and out[2].departure_fixed


def test_first_stop_planned_arrival_overrides_day_start() -> None:
    a = _stop(planned_arrival=time(10, 0), duration_minutes=15)
    out = compute_schedule(START, [a], [])
    assert (out[0].arrival, out[0].departure) == (time(10, 0), time(10, 15))


def test_duration_falls_back_to_kind_default() -> None:
    a, b = _stop("food"), _stop("sight")
    out = compute_schedule(START, [a, b], [_leg(a, b, 0)])
    mins = DEFAULT_DURATION_MINUTES["food"]
    assert out[0].departure == time((8 * 60 + mins) // 60, (8 * 60 + mins) % 60)
    assert out[0].duration_minutes == mins and out[0].duration_is_default


def test_explicit_zero_duration_is_not_defaulted() -> None:
    a = _stop("sight", duration_minutes=0)
    out = compute_schedule(START, [a], [])
    assert out[0].departure == START and not out[0].duration_is_default


def test_planned_arrival_and_departure_imply_duration() -> None:
    a = _stop("sight", planned_arrival=time(9, 0), planned_departure=time(9, 45))
    out = compute_schedule(START, [a], [])
    assert out[0].departure == time(9, 45)


def test_missing_leg_marks_later_etas_unknown() -> None:
    a, b, c = _stop(duration_minutes=10), _stop(duration_minutes=10), _stop(duration_minutes=10)
    out = compute_schedule(START, [a, b, c], [_leg(b, c, 5)])  # a->b uncomputed
    assert not out[0].unknown
    assert out[1].unknown and out[1].arrival is None and out[1].departure is None
    assert out[2].unknown and out[2].arrival is None


def test_fixed_arrival_restores_known_times_after_unknown() -> None:
    a = _stop(duration_minutes=10)
    b = _stop(planned_arrival=time(15, 0), duration_minutes=10)
    c = _stop(duration_minutes=10)
    out = compute_schedule(START, [a, b, c], [_leg(b, c, 20)])
    assert out[1].arrival == time(15, 0) and not out[1].unknown
    assert out[2].arrival == time(15, 30)


def test_non_drive_leg_still_counts_its_duration() -> None:
    a, b = _stop(duration_minutes=0), _stop()
    leg = ScheduleLeg(a.id, b.id, "walk", 600)
    out = compute_schedule(START, [a, b], [leg])
    assert out[1].arrival == time(8, 10)


def test_past_midnight_flagged() -> None:
    a = _stop(planned_arrival=time(23, 30), duration_minutes=60)
    out = compute_schedule(START, [a], [])
    assert out[0].departure == time(0, 30) and out[0].next_day


def test_empty_day() -> None:
    assert compute_schedule(START, [], []) == []


def test_zero_duration_uses_planned_span_when_both_times_set() -> None:
    a = _stop("sight", duration_minutes=0, planned_arrival=time(16, 30), planned_departure=time(18))
    b = _stop("sight", duration_minutes=30)
    out = compute_schedule(START, [a, b], [_leg(a, b, 10)])
    assert out[0].duration_minutes == 90 and not out[0].duration_is_default
    assert out[1].arrival == time(18, 10)


def test_departure_before_arrival_spans_midnight() -> None:
    a = _stop("food", duration_minutes=0, planned_arrival=time(22), planned_departure=time(1))
    out = compute_schedule(START, [a], [])
    assert out[0].duration_minutes == 180 and out[0].next_day


def test_zero_duration_without_both_times_is_zero_minutes() -> None:
    a = _stop("sight", duration_minutes=0, planned_arrival=time(16, 30))
    out = compute_schedule(START, [a], [])
    assert out[0].duration_minutes == 0 and out[0].departure == time(16, 30)
