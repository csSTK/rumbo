from sqlalchemy import select

from rumbo.config import get_settings
from rumbo.integrations.pois import PoiRateLimitedError, get_poi_source
from rumbo.pois.hours_fill import REQUEST_MAX_CALLS
from rumbo.trips.models import Place
from tests.helpers.trips import _day, _stop, _trip
from tests.pois.test_hours_fill import FakeHours, _place


def _url(t: str, d: str) -> str:
    return f"/api/trips/{t}/days/{d}/opening-hours-fill"


async def _setup(make_actor, db_session, refs=("osm:node/1", "osm:node/2")):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    fake = FakeHours()
    fake.by_ids = {"node/1": "Mo-Su 09:00-18:00"}
    a.app.dependency_overrides[get_poi_source] = lambda: fake
    t = await _trip(a)
    d = await _day(a, t)
    places = []
    for i, ref in enumerate(refs):
        p = await _place(db_session, name=f"P{i}", ref=ref)
        await db_session.commit()
        await _stop(a, t, d["id"], str(p.id))
        places.append(p)
    return a, fake, t, d["id"], places


async def test_fills_the_day_stop_places_and_returns_the_count(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, places = await _setup(make_actor, db_session)
    r = await a.post(_url(t, d), {})
    assert r.status_code == 200, r.text
    assert r.json() == {"filled": 1}
    db_session.expire_all()
    rows = {p.external_ref: p for p in await db_session.scalars(select(Place))}
    assert rows["osm:node/1"].opening_hours == "Mo-Su 09:00-18:00"
    assert rows["osm:node/2"].opening_hours is None
    assert rows["osm:node/2"].opening_hours_checked_at is not None
    again = await a.post(_url(t, d), {})
    assert again.json() == {"filled": 0} and len(fake.id_calls) == 1  # both stamped now


async def test_viewer_forbidden_and_foreign_trip_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, _ = await _setup(make_actor, db_session)
    v = await make_actor("v@example.com")
    v.app.dependency_overrides[get_poi_source] = lambda: fake
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    assert (await v.post(_url(t, d), {})).status_code == 403
    x = await make_actor("x@example.com")
    x.app.dependency_overrides[get_poi_source] = lambda: fake
    assert (await x.post(_url(t, d), {})).status_code == 404
    assert fake.id_calls == []


async def test_unknown_day_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _, _ = await _setup(make_actor, db_session)
    r = await a.post(_url(t, "00000000-0000-0000-0000-000000000000"), {})
    assert r.status_code == 404


async def test_rate_limits_per_user(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, d, _ = await _setup(make_actor, db_session)
    limit = get_settings().hours_fill_rate_limit
    for _ in range(limit):
        assert (await a.post(_url(t, d), {})).status_code == 200
    r = await a.post(_url(t, d), {})
    assert r.status_code == 429 and "Retry-After" in r.headers


async def test_overpass_429_returns_without_writes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, _ = await _setup(make_actor, db_session)
    fake.error = PoiRateLimitedError("slow", 30)
    r = await a.post(_url(t, d), {})
    assert r.status_code == 200 and r.json() == {"filled": 0}
    db_session.expire_all()
    rows = list(await db_session.scalars(select(Place)))
    assert all(p.opening_hours is None and p.opening_hours_checked_at is None for p in rows)


async def test_day_of_another_trip_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, _, _ = await _setup(make_actor, db_session)
    other = await _trip(a)
    other_day = await _day(a, other)
    r = await a.post(_url(t, other_day["id"]), {})
    assert r.status_code == 404
    assert fake.id_calls == [] and fake.near_calls == []


async def test_place_with_hours_is_untouched_and_not_queried(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d, places = await _setup(make_actor, db_session, refs=("osm:node/1",))
    pid = places[0].id
    places[0].opening_hours = "Mo 10:00-11:00"
    await db_session.commit()
    r = await a.post(_url(t, d), {})
    assert r.status_code == 200 and r.json() == {"filled": 0}
    assert fake.id_calls == [] and fake.near_calls == []
    db_session.expire_all()
    assert (await db_session.get(Place, pid)).opening_hours == "Mo 10:00-11:00"


async def test_one_request_makes_a_bounded_number_of_overpass_calls(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    refs = ["osm:node/1"] + [None] * 15
    a, fake, t, d, places = await _setup(make_actor, db_session, refs=refs)
    r = await a.post(_url(t, d), {})
    assert r.status_code == 200, r.text
    assert len(fake.id_calls) == 1 and len(fake.near_calls) == REQUEST_MAX_CALLS - 1
    db_session.expire_all()
    rows = list(
        await db_session.scalars(select(Place).where(Place.opening_hours_checked_at.is_(None)))
    )
    assert len(rows) == 5  # left due for the next request or the job
    await a.post(_url(t, d), {})
    assert len(fake.near_calls) == 15
