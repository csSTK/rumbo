"""Splitting a too-long drive day into nights: pure cut-point maths (no DB, no I/O).

The rule: B = 0.9 x limit; N is the smallest number of cuts at k x B (k = 1..N) such that
total - N x B <= limit (0 when total <= limit). A cut is placed inside a leg by spreading the leg's
duration over its stored line by distance. Every part is at most the limit.
"""

import math
from collections.abc import Sequence
from dataclasses import dataclass

from rumbo.integrations.pois import LonLat
from rumbo.planner.feasibility import DEFAULT_MAX_DRIVE_MINUTES
from rumbo.pois.charging import point_along, polyline_length_m

CUT_FRACTION = 0.9  # a part is planned at 90% of the limit
_EPS = 1e-9


class OvernightRouteError(Exception):
    """A driving leg has no usable geometry or duration (the endpoint maps it to 422 no_route)."""


@dataclass(frozen=True)
class DriveLeg:
    line: list[LonLat] | None
    duration_minutes: float | None
    distance_m: float | None = None


@dataclass(frozen=True)
class OvernightCut:
    index: int  # 1-based
    point: LonLat
    leg_index: int
    fraction: float  # along the leg, 0..1
    cumulative_minutes: float


@dataclass(frozen=True)
class CutPlan:
    cuts: list[OvernightCut]
    part_minutes: list[float]  # len(cuts) + 1, sums to the day's drive minutes
    total_minutes: float
    limit_minutes: int


@dataclass(frozen=True)
class StopArrival:
    stop_id: str
    arrival_minutes: float  # cumulative drive minutes at arrival


def plan_cuts(legs: Sequence[DriveLeg], max_drive_minutes: int | None) -> CutPlan:
    """The extra nights of a day driven as `legs` in order, with where each one falls."""
    limit = max_drive_minutes if max_drive_minutes else DEFAULT_MAX_DRIVE_MINUTES
    lines: list[list[LonLat]] = []
    durations: list[float] = []
    for leg in legs:
        if (
            leg.line is None
            or len(leg.line) < 2
            or leg.duration_minutes is None
            or leg.duration_minutes <= 0
        ):
            raise OvernightRouteError("leg without geometry or duration")
        lines.append(leg.line)
        durations.append(float(leg.duration_minutes))
    total = sum(durations)
    if total <= limit:
        return CutPlan([], [total], total, limit)
    step = CUT_FRACTION * limit
    count = math.ceil((total - limit) / step - _EPS)
    cut_minutes = [k * step for k in range(1, count + 1)]
    parts = [b - a for a, b in zip([0.0, *cut_minutes], [*cut_minutes, total], strict=True)]
    cuts: list[OvernightCut] = []
    for k, at in enumerate(cut_minutes, start=1):
        start = 0.0
        for i, dur in enumerate(durations):
            if at <= start + dur + _EPS or i == len(durations) - 1:
                fraction = min(max((at - start) / dur, 0.0), 1.0)
                line = lines[i]
                point = point_along(line, fraction * polyline_length_m(line))
                cuts.append(OvernightCut(k, point, i, fraction, at))
                break
            start += dur
    return CutPlan(cuts, parts, total, limit)


def assign_stops(stops: Sequence[StopArrival], cuts: Sequence[OvernightCut]) -> list[int]:
    """Part index (0-based) per stop, in the given order: arrival <= cut k goes to part k-1
    (the part that ends at that cut), later arrivals to the next part."""
    return [sum(1 for c in cuts if s.arrival_minutes > c.cumulative_minutes + _EPS) for s in stops]
