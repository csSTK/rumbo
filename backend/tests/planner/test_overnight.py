import pytest

from rumbo.planner.overnight import (
    DriveLeg,
    OvernightRouteError,
    StopArrival,
    assign_stops,
    plan_cuts,
)
from rumbo.pois.charging import point_along, polyline_length_m

H = 60


def straight(lon0: float, lon1: float, minutes: float) -> DriveLeg:
    return DriveLeg([(lon0, 45.0), (lon1, 45.0)], minutes, None)


def test_13h_day_6h_limit_gives_two_cuts():
    plan = plan_cuts([straight(0, 13, 13 * H)], 6 * H)
    assert [round(c.cumulative_minutes) for c in plan.cuts] == [324, 648]
    assert [round(p) for p in plan.part_minutes] == [324, 324, 132]
    assert [c.index for c in plan.cuts] == [1, 2]
    assert all(c.leg_index == 0 for c in plan.cuts)
    assert plan.cuts[0].point[0] == pytest.approx(324 / 60, abs=0.01)


@pytest.mark.parametrize("minutes", [6 * H, 5 * H, 1])
def test_no_cut_at_or_below_limit(minutes):
    plan = plan_cuts([straight(0, 5, minutes)], 6 * H)
    assert plan.cuts == []
    assert plan.part_minutes == [minutes]


def test_just_over_limit_gives_one_cut_at_90_percent():
    plan = plan_cuts([straight(0, 5, 6 * H + 1)], 6 * H)
    assert len(plan.cuts) == 1
    assert plan.cuts[0].cumulative_minutes == pytest.approx(0.9 * 6 * H)


@pytest.mark.parametrize(
    ("hours", "cuts", "tail"),
    [(11.6, 2, None), (11.0, 1, None), (10.8, 1, 5.4)],
)
def test_boundary_table(hours, cuts, tail):
    plan = plan_cuts([straight(0, 10, hours * H)], 6 * H)
    assert len(plan.cuts) == cuts
    assert max(plan.part_minutes) <= 6 * H + 1e-6
    if tail is not None:
        assert plan.part_minutes[-1] == pytest.approx(tail * H)


def test_no_part_exceeds_limit_over_a_sweep():
    for total in range(1, 2400, 7):
        plan = plan_cuts([straight(0, 10, total)], 360)
        assert max(plan.part_minutes) <= 360 + 1e-6
        assert sum(plan.part_minutes) == pytest.approx(total)


def test_cut_inside_second_leg_is_at_the_right_fraction():
    legs = [straight(0, 2, 100), DriveLeg([(2, 45.0), (3, 46.0), (6, 46.0)], 100, None)]
    plan = plan_cuts(legs, 120)  # B = 108, total 200 -> 1 cut at 108
    cut = plan.cuts[0]
    assert cut.leg_index == 1
    assert cut.fraction == pytest.approx(0.08)
    line = legs[1].line
    assert cut.point == point_along(line, 0.08 * polyline_length_m(line))


def test_single_leg_holding_two_cuts():
    plan = plan_cuts([straight(0, 1, 100), straight(1, 20, 700)], 360)
    assert [c.leg_index for c in plan.cuts] == [1, 1]
    assert plan.cuts[1].fraction == pytest.approx((648 - 100) / 700)


def test_default_limit_used_when_trip_limit_is_null():
    plan = plan_cuts([straight(0, 10, 500)], None)
    assert plan.limit_minutes == 480
    assert len(plan.cuts) == 1
    assert plan_cuts([straight(0, 10, 480)], None).cuts == []


def test_assign_stops_before_at_and_after_cut_keep_order():
    plan = plan_cuts([straight(0, 13, 13 * H)], 6 * H)  # cuts at 324, 648
    stops = [
        StopArrival(s, m) for s, m in [("a", 10), ("b", 324), ("c", 325), ("d", 700), ("e", 648)]
    ]
    assert assign_stops(stops, plan.cuts) == [0, 0, 1, 2, 1]
    assert assign_stops(stops, []) == [0] * 5


@pytest.mark.parametrize(
    "leg",
    [
        DriveLeg(None, 60),
        DriveLeg([(0, 0)], 60),
        DriveLeg([(0, 0), (1, 1)], None),
        DriveLeg([(0, 0), (1, 1)], 0),
    ],
)
def test_leg_without_geometry_or_duration_raises(leg):
    with pytest.raises(OvernightRouteError):
        plan_cuts([straight(0, 1, 60), leg], 360)
