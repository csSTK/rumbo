import uuid

from sqlalchemy import update

from rumbo.config import get_settings
from rumbo.integrations.routing import (
    MAX_MATRIX_POINTS,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    Unroutable,
    get_router,
)
from rumbo.trips.models import Day, Lodging, Stay, Stop
from tests.helpers.trips import _day, _place, _stop, _trip
from tests.trips.test_trip_destination_api import _cached


class FakeMatrix:
    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.error: Exception | None = None

    async def route(self, origin, destination, profile, *, dimensions=None):  # type: ignore[no-untyped-def]
        return Unroutable()  # leg computation after stop writes is not under test

    async def matrix(self, points, profile):  # type: ignore[no-untyped-def]
        self.calls.append((list(points), profile))
        if self.error:
            raise self.error
        n = len(points)
        return [[None if i == j else float(10 * (i + 1) + j) for j in range(n)] for i in range(n)]


def _url(t: str, d: str) -> str:
    return f"/api/trips/{t}/days/{d}/travel-matrix"


async def _setup(make_actor, db_session, n=3, **trip_extra):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    fake = FakeMatrix()
    a.app.dependency_overrides[get_router] = lambda: fake
    t = await _trip(a, **{"vehicle_profile": "car", **trip_extra})
    d = await _day(a, t)
    stops = []
    for i in range(n):
        p = await _place(db_session, f"P{i}")
        stops.append((await _stop(a, t, d["id"], p))["id"])
    return a, fake, t, d["id"], stops


async def test_returns_matrix_in_stop_order(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    r = await a.post(_url(t, d), {"stop_ids": stops})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["profile"] == "car" and body["point_ids"] == stops
    assert body["durations_s"][0][1] == 11 and body["durations_s"][1][1] is None
    ((points, profile),) = fake.calls
    assert profile == "car" and len(points) == 3 and points[0] == (-9.5, 38.78)


async def test_city_trip_uses_foot(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(
        make_actor, db_session, travel_style="city_trip", vehicle_profile=None
    )
    r = await a.post(_url(t, d), {"stop_ids": stops})
    assert r.status_code == 200, r.text
    assert r.json()["profile"] == "foot" and fake.calls[0][1] == "foot"


async def test_start_place_first_for_origin_lodging_and_stay(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session, n=2)
    origin = str((await _cached(db_session, "Home")).id)
    lodging_place = await _place(db_session, "Hotel")
    stay_place = await _place(db_session, "Town")
    await a.patch(f"/api/trips/{t}", {"origin_place_id": origin})
    tid = uuid.UUID(t)
    lodging = Lodging(trip_id=tid, place_id=uuid.UUID(lodging_place))
    stay = Stay(trip_id=tid, place_id=uuid.UUID(stay_place), position=0, nights=1)
    db_session.add_all([lodging, stay])
    await db_session.commit()
    for place in (origin, lodging_place, stay_place):
        r = await a.post(_url(t, d), {"stop_ids": stops, "start_place_id": place})
        assert r.status_code == 200, r.text
        assert r.json()["point_ids"] == [place, *stops]
    assert len(fake.calls[0][0]) == 3


async def test_rejects_start_place_not_of_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    other = await _place(db_session, "Elsewhere")
    r = await a.post(_url(t, d), {"stop_ids": stops, "start_place_id": other})
    assert r.status_code == 422
    assert fake.calls == []


async def test_rejects_start_place_of_deleted_lodging(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from datetime import UTC, datetime

    a, fake, t, d, stops = await _setup(make_actor, db_session)
    place = await _place(db_session, "Hotel")
    db_session.add(
        Lodging(trip_id=uuid.UUID(t), place_id=uuid.UUID(place), deleted_at=datetime.now(UTC))
    )
    await db_session.commit()
    r = await a.post(_url(t, d), {"stop_ids": stops, "start_place_id": place})
    assert r.status_code == 422 and fake.calls == []


async def test_rejects_invalid_stop_lists(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    d2 = (await _day(a, t))["id"]
    p = str((await _cached(db_session, "Z")).id)
    foreign_day_stop = (await _stop(a, t, d2, p))["id"]
    t2 = await _trip(a)
    d3 = (await _day(a, t2))["id"]
    foreign_trip_stop = (await _stop(a, t2, d3, p))["id"]
    await db_session.execute(
        update(Stop).where(Stop.id == uuid.UUID(stops[2])).values(deleted_at=_now())
    )
    await db_session.commit()
    bodies = [
        [stops[0]],  # fewer than two
        [stops[0], stops[0]],  # duplicate
        [stops[0], foreign_day_stop],
        [stops[0], foreign_trip_stop],
        [stops[0], stops[2]],  # deleted
        [stops[0], str(uuid.uuid4())],
        [str(uuid.uuid4())] * 2,
    ]
    for ids in bodies:
        r = await a.post(_url(t, d), {"stop_ids": ids})
        assert r.status_code == 422, (ids, r.text)
    assert fake.calls == []


def _now():  # type: ignore[no-untyped-def]
    from datetime import UTC, datetime

    return datetime.now(UTC)


async def test_rejects_unknown_or_deleted_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    assert (await a.post(_url(t, str(uuid.uuid4())), {"stop_ids": stops})).status_code == 404
    await db_session.execute(update(Day).where(Day.id == uuid.UUID(d)).values(deleted_at=_now()))
    await db_session.commit()
    assert (await a.post(_url(t, d), {"stop_ids": stops})).status_code == 404
    assert fake.calls == []


async def test_rejects_too_many_points(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session, n=MAX_MATRIX_POINTS)
    assert (await a.post(_url(t, d), {"stop_ids": stops})).status_code == 200
    origin = str((await _cached(db_session, "Home")).id)
    await a.patch(f"/api/trips/{t}", {"origin_place_id": origin})
    r = await a.post(_url(t, d), {"stop_ids": stops, "start_place_id": origin})
    assert r.status_code == 422
    assert len(fake.calls) == 1


async def test_viewer_forbidden_and_foreign_trip_404_and_anonymous_401(  # type: ignore[no-untyped-def]
    make_actor, db_session, client
) -> None:
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    v = await make_actor("v@example.com")
    v.app.dependency_overrides[get_router] = lambda: fake
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    assert (await v.post(_url(t, d), {"stop_ids": stops})).status_code == 403
    x = await make_actor("x@example.com")
    x.app.dependency_overrides[get_router] = lambda: fake
    assert (await x.post(_url(t, d), {"stop_ids": stops})).status_code == 404
    assert (await client.post(_url(t, d), json={"stop_ids": stops})).status_code in (401, 403)
    assert fake.calls == []


async def test_trip_without_profile_gets_409(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session, vehicle_profile=None)
    r = await a.post(_url(t, d), {"stop_ids": stops})
    assert r.status_code == 409 and r.json()["code"] == "routing_not_applicable"
    assert fake.calls == []


async def test_maps_routing_errors(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    cases = [
        (RoutingNotConfiguredError(), 503, "routing_unavailable"),
        (RoutingQuotaError("q", retry_after=42), 429, "rate_limited"),
        (RoutingError("boom"), 502, "routing_failed"),
    ]
    for error, status, code in cases:
        fake.error = error
        r = await a.post(_url(t, d), {"stop_ids": stops})
        assert r.status_code == status and r.json()["code"] == code, r.text
        if status == 429:
            assert r.headers["retry-after"] == "42"


async def test_per_user_rate_limit(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    base = a.app.dependency_overrides[get_settings]()
    s = base.model_copy(update={"routing_matrix_rate_limit": 2})
    a.app.dependency_overrides[get_settings] = lambda: s
    assert (await a.post(_url(t, d), {"stop_ids": stops})).status_code == 200
    assert (await a.post(_url(t, d), {"stop_ids": stops})).status_code == 200
    r = await a.post(_url(t, d), {"stop_ids": stops})
    assert r.status_code == 429 and "retry-after" in r.headers
    assert len(fake.calls) == 2


async def test_rejects_place_without_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, stops = await _setup(make_actor, db_session)
    r = await a.post(_url(t, d), {"stop_ids": stops, "start_place_id": str(uuid.uuid4())})
    assert r.status_code == 422 and fake.calls == []


async def test_daily_cap_is_429_with_its_own_code(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.integrations.routing import RoutingDailyLimitError

    a, fake, t, d, stops = await _setup(make_actor, db_session)
    fake.error = RoutingDailyLimitError("daily cap")
    r = await a.post(_url(t, d), {"stop_ids": stops})
    assert r.status_code == 429
    assert r.json()["code"] == "routing_daily_limit"
