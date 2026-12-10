from datetime import date

import httpx

from rumbo.holidays.service import _failed_at
from rumbo.integrations.daily_cap import DailyCap
from rumbo.integrations.holidays import (
    HolidayError,
    NagerHolidaySource,
    PublicHoliday,
    get_holiday_source,
)
from rumbo.trips.models import Place
from tests.helpers.trips import _day, _stop, _trip
from tests.trips.conftest import _client


class FakeSource:
    def __init__(self) -> None:
        self.calls: list[tuple[str, int]] = []
        self.fail = False

    async def fetch(self, country: str, year: int) -> list[PublicHoliday]:
        self.calls.append((country, year))
        if self.fail:
            raise HolidayError("down")
        if (country, year) == ("PT", 2027):
            return [PublicHoliday(date(2027, 5, 1), "Dia do Trabalhador", "Labour Day")]
        if (country, year) == ("PT", 2028):
            return [PublicHoliday(date(2028, 1, 1), "Ano Novo", "New Year")]
        return []


async def _place(db, country: str) -> str:  # type: ignore[no-untyped-def]
    p = Place(name=country, location=(1.0, 2.0), country_code=country, timezone="UTC")
    db.add(p)
    await db.commit()
    return str(p.id)


async def _setup(make_actor, db_session):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    fake = FakeSource()
    a.app.dependency_overrides[get_holiday_source] = lambda: fake
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-02")
    d1, d2 = await _day(a, t), await _day(a, t)
    await _stop(a, t, d1["id"], await _place(db_session, "PT"))
    await _stop(a, t, d2["id"], await _place(db_session, "ES"))
    return a, fake, t, d1["id"], d2["id"]


async def test_holiday_shows_only_on_the_day_in_that_country(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, d1, _d2 = await _setup(make_actor, db_session)
    r = await a.get(f"/api/trips/{t}/holidays")
    assert r.status_code == 200, r.text
    assert r.json() == [
        {
            "day_id": d1,
            "date": "2027-05-01",
            "country": "PT",
            "holidays": [{"local_name": "Dia do Trabalhador", "name": "Labour Day"}],
        }
    ]
    assert sorted(fake.calls) == [("ES", 2027), ("PT", 2027)]


async def test_second_call_makes_no_source_call(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, *_ = await _setup(make_actor, db_session)
    first = await a.get(f"/api/trips/{t}/holidays")
    n = len(fake.calls)
    second = await a.get(f"/api/trips/{t}/holidays")
    assert second.json() == first.json() and len(fake.calls) == n


async def test_source_error_returns_200_with_stored_data(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, *_ = await _setup(make_actor, db_session)
    fake.fail = True
    r = await a.get(f"/api/trips/{t}/holidays")
    assert r.status_code == 200 and r.json() == []
    fake.fail = False
    _failed_at.clear()  # the failure backoff has passed
    assert len((await a.get(f"/api/trips/{t}/holidays")).json()) == 1
    fake.fail = True
    assert len((await a.get(f"/api/trips/{t}/holidays")).json()) == 1


async def test_rejects_access_to_foreign_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _fake, t, *_ = await _setup(make_actor, db_session)
    assert (await a.get(f"/api/trips/{t}/holidays")).status_code == 200
    b = await make_actor("b@example.com")
    assert (await b.get(f"/api/trips/{t}/holidays")).status_code == 404


async def test_viewer_can_read(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, fake, t, *_ = await _setup(make_actor, db_session)
    b = await make_actor("b@example.com")
    b.app.dependency_overrides[get_holiday_source] = lambda: fake
    inv = await a.invite(t, "b@example.com", "viewer")
    assert inv.status_code == 201, inv.text
    r = await b.get(f"/api/trips/{t}/holidays")
    assert r.status_code == 200 and len(r.json()) == 1


async def test_requires_session(make_actor, db_session, settings) -> None:  # type: ignore[no-untyped-def]
    a, _fake, t, *_ = await _setup(make_actor, db_session)
    assert (await a.get(f"/api/trips/{t}/holidays")).status_code == 200
    async with _client(a.app, db_session, settings) as anon:
        assert (await anon.get(f"/api/trips/{t}/holidays")).status_code == 401


async def test_trip_over_new_year_fetches_both_years(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    fake = FakeSource()
    a.app.dependency_overrides[get_holiday_source] = lambda: fake
    t = await _trip(a, start_date="2027-12-31", end_date="2028-01-01")
    pt = await _place(db_session, "PT")
    d1, d2 = await _day(a, t), await _day(a, t)
    await _stop(a, t, d1["id"], pt)
    await _stop(a, t, d2["id"], pt)
    r = await a.get(f"/api/trips/{t}/holidays")
    assert r.status_code == 200, r.text
    assert sorted(fake.calls) == [("PT", 2027), ("PT", 2028)]
    assert r.json() == [
        {
            "day_id": d2["id"],
            "date": "2028-01-01",
            "country": "PT",
            "holidays": [{"local_name": "Ano Novo", "name": "New Year"}],
        }
    ]


async def test_deleted_trip_returns_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _fake, t, *_ = await _setup(make_actor, db_session)
    assert (await a.get(f"/api/trips/{t}/holidays")).status_code == 200
    assert (await a.delete(f"/api/trips/{t}")).status_code == 204
    assert (await a.get(f"/api/trips/{t}/holidays")).status_code == 404


async def test_exhausted_daily_cap_returns_stored_rows_without_more_source_calls(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    _failed_at.clear()
    requested: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested.append(request.url.path)
        row = {"date": "2027-12-31", "localName": "Fim", "name": "Year End", "global": True}
        return httpx.Response(200, json=[row])

    # The real adapter with a real cap of one request: 2027 is fetched, 2028 hits the cap.
    source = NagerHolidaySource(
        "https://nager.test", transport=httpx.MockTransport(handler), daily_cap=DailyCap(1)
    )
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_holiday_source] = lambda: source
    t = await _trip(a, start_date="2027-12-31", end_date="2028-01-01")
    pt = await _place(db_session, "PT")
    d1, d2 = await _day(a, t), await _day(a, t)
    await _stop(a, t, d1["id"], pt)
    await _stop(a, t, d2["id"], pt)
    try:
        r = await a.get(f"/api/trips/{t}/holidays")
        assert r.status_code == 200, r.text
        assert [(e["date"], e["holidays"][0]["name"]) for e in r.json()] == [
            ("2027-12-31", "Year End")
        ]
        assert requested == ["/api/v3/PublicHolidays/2027/PT"]
        _failed_at.clear()  # the failure backoff has passed; only the cap still blocks 2028
        again = await a.get(f"/api/trips/{t}/holidays")
        assert again.status_code == 200 and again.json() == r.json()
        assert len(requested) == 1
    finally:
        _failed_at.clear()
