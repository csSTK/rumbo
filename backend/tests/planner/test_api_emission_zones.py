"""GET /feasibility fills unchecked driving legs with their low-emission zone snapshot."""

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.integrations.pois.base import PoiTimeoutError
from rumbo.trips import legs
from rumbo.trips.models import RouteLeg
from tests.helpers.trips import _day, _place, _stop, _trip
from tests.pois.test_emission_zones import FakeZoneSource, U, _zone

THROUGH = [(2.0, 41.2), (3.0, 41.2)]  # crosses both arms of the U


@pytest.fixture
def maker(db_session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(
        bind=db_session.bind, expire_on_commit=False, join_transaction_mode="create_savepoint"
    )


def _use_source(monkeypatch, maker, source) -> None:  # type: ignore[no-untyped-def]
    monkeypatch.setattr(legs, "_zone_check_factory", lambda: legs.ZoneCheck(maker, source))


async def _null_leg_trip(a, db_session):  # type: ignore[no-untyped-def]
    t = await _trip(a, vehicle_profile="car")
    place = await _place(db_session)
    d = await _day(a, t)
    s0 = await _stop(a, t, d["id"], place, kind="sight")
    s1 = await _stop(a, t, d["id"], place, kind="sight")
    leg = RouteLeg(
        trip_id=t, from_stop_id=s0["id"], to_stop_id=s1["id"], mode="drive",
        distance_m=1000, duration_s=600, geometry=THROUGH,
    )  # fmt: skip
    from datetime import UTC, datetime

    leg.computed_at = datetime.now(UTC)
    db_session.add(leg)
    await db_session.flush()
    return t, d, leg


def _source() -> FakeZoneSource:
    return FakeZoneSource([_zone("relation/1", [U], name="Zona U", country="ES")])


async def test_feasibility_fills_a_null_leg_and_returns_the_issue(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    _use_source(monkeypatch, maker, _source())
    a = await make_actor("a@example.com")
    t, d, leg = await _null_leg_trip(a, db_session)
    r = await a.get(f"/api/trips/{t}/feasibility")
    assert r.status_code == 200, r.text
    (issue,) = [i for i in r.json() if i["code"] == "low_emission_zone"]
    assert issue["day_id"] == d["id"] and issue["params"]["day"] == 1
    assert [z["name"] for z in issue["params"]["zones"]] == ["Zona U"]
    await db_session.refresh(leg)
    assert [z["osm_ref"] for z in leg.low_emission_zones] == ["relation/1"]


async def test_day_schedule_carries_the_issue_of_a_stored_snapshot(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    _use_source(monkeypatch, maker, _source())
    a = await make_actor("a@example.com")
    t, d, leg = await _null_leg_trip(a, db_session)
    await a.get(f"/api/trips/{t}/feasibility")
    r = await a.get(f"/api/trips/{t}/days/{d['id']}/schedule")
    assert r.status_code == 200, r.text
    assert "low_emission_zone" in {i["code"] for i in r.json()["issues"]}


async def test_failing_source_answers_200_without_the_issue(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    source = _source()
    source.error = PoiTimeoutError("slow")
    _use_source(monkeypatch, maker, source)
    a = await make_actor("a@example.com")
    t, d, leg = await _null_leg_trip(a, db_session)
    r = await a.get(f"/api/trips/{t}/feasibility")
    assert r.status_code == 200
    assert "low_emission_zone" not in {i["code"] for i in r.json()}
    row = await db_session.scalar(select(RouteLeg).where(RouteLeg.id == leg.id))
    assert row is not None and row.low_emission_zones is None


async def test_viewer_can_read_it(make_actor, db_session, maker, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    _use_source(monkeypatch, maker, _source())
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    t, d, leg = await _null_leg_trip(a, db_session)
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    r = await viewer.get(f"/api/trips/{t}/feasibility")
    assert r.status_code == 200
    assert "low_emission_zone" in {i["code"] for i in r.json()}


async def test_foreign_trip_gives_404_and_never_calls_the_source(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    source = _source()
    _use_source(monkeypatch, maker, source)
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t, d, leg = await _null_leg_trip(a, db_session)
    assert (await b.get(f"/api/trips/{t}/feasibility")).status_code == 404
    assert source.calls == []


async def test_at_most_five_legs_are_checked_per_request(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    source = _source()
    _use_source(monkeypatch, maker, source)
    a = await make_actor("a@example.com")
    t, d, first = await _null_leg_trip(a, db_session)
    for _ in range(6):
        x = await _stop(a, t, d["id"], await _place(db_session), kind="sight")
        y = await _stop(a, t, d["id"], await _place(db_session), kind="sight")
        db_session.add(
            RouteLeg(
                trip_id=t,
                from_stop_id=x["id"],
                to_stop_id=y["id"],
                mode="drive",
                distance_m=1000,
                duration_s=600,
                geometry=THROUGH,
                computed_at=first.computed_at,
            )  # fmt: skip
        )
    await db_session.flush()
    await a.get(f"/api/trips/{t}/feasibility")
    checked = (
        await db_session.scalars(
            select(RouteLeg).where(RouteLeg.trip_id == t, RouteLeg.low_emission_zones.is_not(None))
        )
    ).all()
    assert len(checked) == 5
