import itertools
import uuid
from datetime import date

import pytest

from rumbo.holidays.models import PublicHoliday
from rumbo.integrations.pois import PoiCategory, PoiError, PoiRateLimitedError, get_poi_source
from rumbo.trips.models import Day, Lodging, Stay
from tests.helpers.pois import FakeSource, _place, _setup, _stop

_ids = itertools.count(1)
LON, LAT = -7.9, 38.5
KM = 1 / 111.195  # degrees of latitude per km


def _poi(category, name, km, hours=None):  # type: ignore[no-untyped-def]
    from rumbo.integrations.pois import PoiResult

    return PoiResult(
        osm_id=f"node/{next(_ids)}",
        name=name,
        longitude=LON,
        latitude=LAT + km * KM,
        category=category,
        details={},
        opening_hours=hours,
    )


class IndoorSource(FakeSource):
    def __init__(self) -> None:
        super().__init__()
        self.indoor: list = []
        self.cafes: list = []
        self.indoor_calls: list[tuple[object, int]] = []

    async def search_indoor(self, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        self.indoor_calls.append((point, radius_m))
        if self.error:
            raise self.error
        return list(self.indoor)

    async def search_around(self, point, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        self.calls.append((point, radius_m, list(categories)))
        if self.error:
            raise self.error
        return list(self.cafes)


@pytest.fixture
def source() -> IndoorSource:
    return IndoorSource()


def _url(trip_id: str, day) -> str:  # type: ignore[no-untyped-def]
    return f"/api/trips/{trip_id}/days/{day.id}/indoor-ideas"


async def _anchored(alice, db, *, start="2026-04-30"):  # type: ignore[no-untyped-def]
    trip_id, d0, d1 = await _setup(alice, db, start=start)
    await _stop(db, d0, 0, await _place(db, "Evora", LON, LAT))
    return trip_id, d0, d1


async def test_anchor_lodging_beats_stay_beats_last_stop(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session)
    tid = d0.trip_id
    last = await _place(db_session, "Last", -7.0, 38.0)
    stay_place = await _place(db_session, "StayPlace", -8.0, 39.0)
    lodge_place = await _place(db_session, "LodgePlace", -9.0, 40.0)
    await _stop(db_session, d0, 0, last)
    r = await alice.get(_url(trip_id, d0))
    assert r.json()["anchor"]["name"] == "Last"
    stay = Stay(trip_id=tid, place_id=stay_place.id, position=0, nights=2)
    db_session.add(stay)
    await db_session.flush()
    d0.stay_id = stay.id
    await db_session.flush()
    source.indoor = []
    r = await alice.get(_url(trip_id, d0))
    assert r.json()["anchor"]["name"] == "StayPlace"
    lodging = Lodging(trip_id=tid, place_id=lodge_place.id)
    db_session.add(lodging)
    await db_session.flush()
    d0.lodging_id = lodging.id
    await db_session.flush()
    r = await alice.get(_url(trip_id, d0))
    assert r.json()["anchor"]["name"] == "LodgePlace"
    points = [p for p, _ in source.indoor_calls]
    assert [(round(p[0]), round(p[1])) for p in points] == [(-7, 38), (-8, 39), (-9, 40)]


async def test_day_without_anchor_is_empty_without_provider_call(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session)
    r = await alice.get(_url(trip_id, d0))
    assert r.status_code == 200
    assert r.json()["anchor"] is None and r.json()["ideas"] == []
    assert source.indoor_calls == [] and source.calls == []


@pytest.mark.parametrize(
    ("style", "radius", "inside", "outside"),
    [("city_trip", 5000, 4.9, 5.1), ("road_trip", 15000, 14.9, 15.1)],
)
async def test_radius_by_travel_style(  # type: ignore[no-untyped-def]
    alice, source, db_session, style, radius, inside, outside
) -> None:
    trip_id, d0, _ = await _anchored(alice, db_session)
    assert (await alice.patch(f"/api/trips/{trip_id}", {"travel_style": style})).status_code == 200
    source.indoor = [
        _poi(PoiCategory.MUSEUM, "In", inside),
        _poi(PoiCategory.MUSEUM, "Out", outside),
    ]
    body = (await alice.get(_url(trip_id, d0))).json()
    assert source.indoor_calls[0][1] == radius
    assert body["radius_m"] == radius
    assert [i["place"]["name"] for i in body["ideas"] if i["category"] == "museum"] == ["In"]


async def test_backpacking_uses_wide_radius(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _anchored(alice, db_session)
    await alice.patch(f"/api/trips/{trip_id}", {"travel_style": "backpacking"})
    await alice.get(_url(trip_id, d0))
    assert source.indoor_calls[0][1] == 15000


async def test_closed_weekday_dropped_and_unknown_when_no_hours(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _anchored(alice, db_session)  # Thursday 2026-04-30
    source.indoor = [
        _poi(PoiCategory.MUSEUM, "MondayOnly", 1, "Mo 10:00-18:00"),
        _poi(PoiCategory.MUSEUM, "NoHours", 0.5),
        _poi(PoiCategory.CINEMA, "Daily", 3, "Mo-Su 10:00-18:00"),
        _poi(PoiCategory.MALL, "Nearer", 2, "Th 09:00-20:00"),
    ]
    ideas = (await alice.get(_url(trip_id, d0))).json()["ideas"]
    assert [(i["place"]["name"], i["open_today"]) for i in ideas] == [
        ("Nearer", "open"),
        ("Daily", "open"),
        ("NoHours", "unknown"),
    ]
    assert ideas[0]["opening_hours"] == "Th 09:00-20:00"
    assert ideas[0]["distance_m"] == pytest.approx(2000, abs=20)
    assert uuid.UUID(ideas[0]["place"]["id"])


async def test_ph_off_applies_on_stored_holiday_only(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, d1 = await _anchored(alice, db_session)  # d0 Apr 30, d1 May 1
    await _stop(db_session, d1, 0, await _place(db_session, "Evora", LON, LAT))
    db_session.add(
        PublicHoliday(
            country="PT", year=2026, date=date(2026, 5, 1), local_name="Dia", name="Labour Day"
        )
    )
    await db_session.flush()
    source.indoor = [_poi(PoiCategory.MUSEUM, "Museu", 1, "Mo-Su 10:00-18:00; PH off")]
    assert len((await alice.get(_url(trip_id, d0))).json()["ideas"]) == 1
    assert (await alice.get(_url(trip_id, d1))).json()["ideas"] == []


async def test_undated_trip_marks_everything_unknown(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _anchored(alice, db_session, start="")
    source.indoor = [_poi(PoiCategory.MUSEUM, "Sunday", 1, "Su 10:00-18:00")]
    ideas = (await alice.get(_url(trip_id, d0))).json()["ideas"]
    assert [i["open_today"] for i in ideas] == ["unknown"]


async def test_at_most_six_open_before_unknown_by_distance(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _anchored(alice, db_session)
    source.indoor = [_poi(PoiCategory.MUSEUM, f"U{i}", 0.1 * (i + 1)) for i in range(4)] + [
        _poi(PoiCategory.MUSEUM, f"O{i}", 1 + i, "Mo-Su 00:00-24:00") for i in range(4)
    ]
    ideas = (await alice.get(_url(trip_id, d0))).json()["ideas"]
    assert [i["place"]["name"] for i in ideas] == ["O0", "O1", "O2", "O3", "U0", "U1"]
    assert source.calls == []  # six indoor places: no cafe fill-up


async def test_cafes_fill_up_after_indoor_places(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _anchored(alice, db_session)
    source.indoor = [_poi(PoiCategory.MUSEUM, "Far", 4), _poi(PoiCategory.MUSEUM, "Mu", 3)]
    source.cafes = [_poi(PoiCategory.CAFE, f"Cafe{i}", 0.2 * (i + 1)) for i in range(8)]
    ideas = (await alice.get(_url(trip_id, d0))).json()["ideas"]
    assert [i["category"] for i in ideas] == ["museum"] * 2 + ["cafe"] * 4
    assert [i["place"]["name"] for i in ideas[:2]] == ["Mu", "Far"]
    assert source.calls[0][2] == [PoiCategory.CAFE]


async def test_second_request_is_cached_and_not_charged(  # type: ignore[no-untyped-def]
    alice, source, db_session, settings
) -> None:
    trip_id, d0, d1 = await _anchored(alice, db_session)
    await _stop(db_session, d1, 0, await _place(db_session, "Faro", -7.9, 37.0))
    source.indoor = [_poi(PoiCategory.MUSEUM, "Mu", 1)]
    for i in range(settings.poi_rate_limit - 1):
        assert (
            await alice.get(f"/api/places/nearby?near=-9.{i},38.7&category=campsite")
        ).status_code == 200
    assert (await alice.get(_url(trip_id, d0))).status_code == 200  # the last allowed call
    n = (len(source.indoor_calls), len(source.calls))
    for _ in range(3):
        assert (await alice.get(_url(trip_id, d0))).status_code == 200
    assert (len(source.indoor_calls), len(source.calls)) == n
    r = await alice.get(_url(trip_id, d1))
    assert r.status_code == 429
    assert r.headers["Retry-After"] == "60"


async def test_provider_rate_limit_is_429_with_retry_after(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _anchored(alice, db_session)
    source.error = PoiRateLimitedError("busy", 9)
    r = await alice.get(_url(trip_id, d0))
    assert r.status_code == 429
    assert r.headers["Retry-After"] == "9"
    assert r.json()["code"] == "rate_limited"


async def test_provider_failure_is_502_and_writes_nothing(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy import func, select

    from rumbo.trips.models import Place

    trip_id, d0, _ = await _anchored(alice, db_session)
    before = await db_session.scalar(select(func.count()).select_from(Place))
    source.indoor = [_poi(PoiCategory.MUSEUM, "Mu", 1)]
    source.error = PoiError("down")
    assert (await alice.get(_url(trip_id, d0))).status_code == 502
    assert await db_session.scalar(select(func.count()).select_from(Place)) == before


async def test_cafe_failure_after_indoor_is_502_and_writes_nothing(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    from sqlalchemy import func, select

    from rumbo.trips.models import Place

    trip_id, d0, _ = await _anchored(alice, db_session)
    before = await db_session.scalar(select(func.count()).select_from(Place))
    source.indoor = [_poi(PoiCategory.MUSEUM, "Mu", 1)]

    async def boom(*a, **k):  # type: ignore[no-untyped-def]
        raise PoiError("down")

    source.search_around = boom  # type: ignore[method-assign]
    assert (await alice.get(_url(trip_id, d0))).status_code == 502
    assert await db_session.scalar(select(func.count()).select_from(Place)) == before


async def test_viewer_can_read(make_actor, source, db_session) -> None:  # type: ignore[no-untyped-def]
    alice = await make_actor("alice@example.com")
    bob = await make_actor("bob@example.com")
    bob.app.dependency_overrides[get_poi_source] = lambda: source
    trip_id, d0, _ = await _anchored(alice, db_session)
    await alice.invite(trip_id, "bob@example.com", "viewer")
    source.indoor = [_poi(PoiCategory.MUSEUM, "Mu", 1)]
    r = await bob.get(_url(trip_id, d0))
    assert r.status_code == 200 and len(r.json()["ideas"]) == 1


async def test_foreign_trip_and_other_trips_day_are_404(make_actor, source, db_session) -> None:  # type: ignore[no-untyped-def]
    alice = await make_actor("alice@example.com")
    bob = await make_actor("bob@example.com")
    bob.app.dependency_overrides[get_poi_source] = lambda: source
    trip_id, d0, _ = await _anchored(alice, db_session)
    assert (await bob.get(_url(trip_id, d0))).status_code == 404
    other_id, other_day, _ = await _anchored(alice, db_session)
    assert (await alice.get(_url(trip_id, other_day))).status_code == 404
    assert isinstance(other_day, Day) and source.indoor_calls == []


async def test_requires_session(auth_client, db_session) -> None:  # type: ignore[no-untyped-def]
    r = await auth_client.get(f"/api/trips/{uuid.uuid4()}/days/{uuid.uuid4()}/indoor-ideas")
    assert r.status_code == 401
