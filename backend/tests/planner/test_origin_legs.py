import uuid
from datetime import UTC, datetime

from rumbo.planner import feasibility as f
from rumbo.trips.models import RouteLeg
from tests.helpers.trips import _day, _place, _stop, _trip

D0, D1 = uuid.uuid4(), uuid.uuid4()
S = [uuid.uuid4() for _ in range(3)]


def _stops() -> list[f.StopData]:
    return [
        f.StopData(id=S[0], day_id=D0, position=0),
        f.StopData(id=S[1], day_id=D1, position=0),
    ]


def test_start_leg_counts_toward_day_one_and_end_leg_toward_last_day() -> None:
    days = [f.DayData(id=D0, position=0), f.DayData(id=D1, position=1)]
    legs = [
        f.LegData(None, S[0], "drive", 1, 300 * 60, origin_end="start"),
        f.LegData(S[1], None, "drive", 1, 300 * 60, origin_end="end"),
        f.LegData(S[0], S[1], "drive", 1, 200 * 60),
    ]
    trip = f.TripData(start_date=None, max_drive_minutes_per_day=480)
    assert f._drive_minutes_by_day(_stops(), legs) == {D0: 300.0, D1: 500.0}
    out = f.check_drive_time(trip, days, _stops(), legs)
    assert [i.day_id for i in out] == [D1]
    only_start = f.check_drive_time(
        f.TripData(start_date=None, max_drive_minutes_per_day=240), days, _stops(), legs[:1]
    )
    assert [i.day_id for i in only_start] == [D0]


async def test_drive_time_exceeded_on_day_one_includes_start_leg(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, vehicle_profile="car", max_drive_minutes_per_day=240)
    place = await _place(db_session)
    d = await _day(a, t)
    s0 = await _stop(a, t, d["id"], place)
    db_session.add(
        RouteLeg(
            trip_id=t,
            from_stop_id=None,
            to_stop_id=s0["id"],
            origin_end="start",
            mode="drive",
            distance_m=400_000,
            duration_s=300 * 60,
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.commit()
    issues = (await a.get(f"/api/trips/{t}/feasibility")).json()
    exceeded = [i for i in issues if i["code"] == "drive_time_exceeded"]
    assert [i["day_id"] for i in exceeded] == [d["id"]]
