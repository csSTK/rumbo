import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, update

from rumbo.config import get_settings
from rumbo.integrations.routing import (
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    TransitPart,
    TransitPlan,
    Unroutable,
    get_transit_router,
)
from rumbo.trips.models import Place, Stop
from tests.helpers.trips import _day, _place, _stop, _trip


def _plan() -> TransitPlan:
    t0 = datetime(2030, 1, 1, 10, 0, tzinfo=UTC)
    return TransitPlan(
        departure=t0,
        arrival=t0 + timedelta(minutes=20),
        duration_s=1200,
        transfers=0,
        parts=(
            TransitPart(
                mode="walk",
                from_name="A",
                to_name="Stop X",
                departure=t0,
                arrival=t0 + timedelta(minutes=5),
                duration_s=300,
                distance_m=350,
            ),
            TransitPart(
                mode="transit",
                from_name="Stop X",
                to_name="B",
                departure=t0 + timedelta(minutes=5),
                arrival=t0 + timedelta(minutes=20),
                duration_s=900,
                line_short_name="28",
                transit_mode="tram",
                headsign="Martim Moniz",
            ),
        ),
    )


class FakeTransit:
    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.result: TransitPlan | Unroutable = _plan()
        self.error: Exception | None = None

    async def plan(self, origin, destination, depart_at):  # type: ignore[no-untyped-def]
        self.calls.append((origin, destination, depart_at))
        if self.error:
            raise self.error
        return self.result


def _at(minutes: int = 0, days: int = 2) -> str:
    base = (datetime.now(UTC) + timedelta(days=days)).replace(hour=10, minute=0, second=0)
    return (base + timedelta(minutes=minutes)).isoformat()


async def _get(a, trip, s1, s2, at=None):  # type: ignore[no-untyped-def]
    params = {"from_stop": s1, "to_stop": s2, "at": at or _at()}
    return await a.client.get(f"/api/trips/{trip}/transit", params=params)


async def _setup(make_actor, db_session, style="city_trip", **overrides):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    fake = FakeTransit()
    a.app.dependency_overrides[get_transit_router] = lambda: fake
    base = a.app.dependency_overrides[get_settings]()
    s = base.model_copy(update=overrides)
    a.app.dependency_overrides[get_settings] = lambda: s
    t = await _trip(a, travel_style=style)
    d = await _day(a, t)
    p1 = await _place(db_session, "Alfama")
    p2 = await _place(db_session, "Belem")
    await db_session.execute(
        update(Place).where(Place.id == uuid.UUID(p2)).values(location=(-9.2, 38.7))
    )
    await db_session.commit()
    s1 = await _stop(a, t, d["id"], p1)
    s2 = await _stop(a, t, d["id"], p2)
    return a, fake, t, s1["id"], s2["id"]


async def test_returns_plan_with_parts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    r = await _get(a, t, s1, s2)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "ok" and body["duration_s"] == 1200 and body["transfers"] == 0
    assert body["sources_url"] == "https://transitous.org/sources"
    assert [p["mode"] for p in body["parts"]] == ["walk", "transit"]
    assert (
        body["parts"][1]["line_short_name"] == "28" and body["parts"][1]["transit_mode"] == "tram"
    )
    ((origin, destination, _),) = fake.calls
    assert origin == (-9.5, 38.78) and destination == (-9.2, 38.7)


async def test_unroutable_returns_no_plan(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    fake.result = Unroutable()
    r = await _get(a, t, s1, s2)
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "no_plan"
    assert body["departure"] is None and body["parts"] is None and body["duration_s"] is None


async def test_viewer_may_plan(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    v = await make_actor("v@example.com")
    v.app.dependency_overrides[get_transit_router] = lambda: fake
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    r = await _get(v, t, s1, s2)
    assert r.status_code == 200, r.text


async def test_non_member_gets_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    x = await make_actor("x@example.com")
    x.app.dependency_overrides[get_transit_router] = lambda: fake
    assert (await _get(x, t, s1, s2)).status_code == 404
    assert fake.calls == []


async def test_foreign_and_unknown_stops_get_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    other = await _trip(a, travel_style="city_trip")
    od = await _day(a, other)
    foreign = (await _stop(a, other, od["id"], await _place(db_session)))["id"]
    assert (await _get(a, t, s1, foreign)).status_code == 404
    assert (await _get(a, t, foreign, s2)).status_code == 404
    assert (await _get(a, t, s1, str(uuid.uuid4()))).status_code == 404
    assert fake.calls == []


async def test_deleted_stop_gets_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    assert (await a.delete(f"/api/trips/{t}/stops/{s2}")).status_code == 204
    assert (await _get(a, t, s1, s2)).status_code == 404


async def test_stop_with_deleted_place_gets_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    place_id = await db_session.scalar(select(Stop.place_id).where(Stop.id == uuid.UUID(s2)))
    await db_session.execute(
        update(Place).where(Place.id == place_id).values(deleted_at=datetime.now(UTC))
    )
    await db_session.commit()
    assert (await _get(a, t, s1, s2)).status_code == 422
    assert fake.calls == []


async def test_same_stop_twice_gets_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    assert (await _get(a, t, s1, s1)).status_code == 422


@pytest.mark.parametrize("style", ["road_trip", "backpacking"])
async def test_only_city_trips_may_plan(make_actor, db_session, style) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session, style=style)
    r = await _get(a, t, s1, s2)
    assert r.status_code == 422 and r.json()["code"] == "transit_city_trip_only"
    assert fake.calls == []


async def test_at_outside_the_window_gets_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    assert (await _get(a, t, s1, s2, _at(days=-2))).status_code == 422
    assert (await _get(a, t, s1, s2, _at(days=366))).status_code == 422
    assert (await _get(a, t, s1, s2, "2030-01-01T10:00:00")).status_code == 422  # no offset
    assert (await _get(a, t, s1, s2, _at(days=-0))).status_code == 200
    assert fake.calls and len(fake.calls) == 1


async def test_requires_a_session(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    a.client.cookies.clear()
    assert (await _get(a, t, s1, s2)).status_code == 401


async def test_same_slot_hits_the_cache_and_other_slot_calls_again(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    assert (await _get(a, t, s1, s2, _at(0))).status_code == 200
    assert (await _get(a, t, s1, s2, _at(4))).status_code == 200
    assert len(fake.calls) == 1
    assert fake.calls[0][2].minute == 0 and fake.calls[0][2].second == 0
    assert (await _get(a, t, s1, s2, _at(5))).status_code == 200
    assert len(fake.calls) == 2


async def test_per_user_limit_returns_429_with_retry_after(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session, transit_rate_limit=2)
    assert (await _get(a, t, s1, s2)).status_code == 200
    assert (await _get(a, t, s1, s2)).status_code == 200
    r = await _get(a, t, s1, s2)
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    assert int(r.headers["Retry-After"]) > 0


async def test_daily_cap_blocks_upstream_but_serves_cache(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session, transit_daily_limit=1)
    assert (await _get(a, t, s1, s2, _at(0))).status_code == 200
    r = await _get(a, t, s1, s2, _at(60))
    assert r.status_code == 429 and r.json()["code"] == "transit_daily_limit"
    assert int(r.headers["Retry-After"]) > 0
    assert (await _get(a, t, s1, s2, _at(2))).status_code == 200
    assert len(fake.calls) == 1


async def test_upstream_quota_returns_429_with_retry_after(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    fake.error = RoutingQuotaError("q", retry_after=42)
    r = await _get(a, t, s1, s2)
    assert r.status_code == 429 and r.headers["Retry-After"] == "42"


async def test_upstream_error_returns_502(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    fake.error = RoutingError("boom")
    r = await _get(a, t, s1, s2)
    assert r.status_code == 502 and r.json()["code"] == "transit_unavailable"
    assert "boom" not in r.text
    fake.error = None
    assert (await _get(a, t, s1, s2)).status_code == 200  # failures are not cached


async def test_not_configured_returns_503(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, s1, s2 = await _setup(make_actor, db_session)
    del a.app.dependency_overrides[get_transit_router]  # real dependency, no TRANSIT_CONTACT
    r = await _get(a, t, s1, s2)
    assert r.status_code == 503 and r.json()["code"] == "transit_not_configured"
    a.app.dependency_overrides[get_transit_router] = lambda: fake
    fake.error = RoutingNotConfiguredError("x")
    r = await _get(a, t, s1, s2)
    assert r.status_code == 503 and r.json()["code"] == "transit_not_configured"
