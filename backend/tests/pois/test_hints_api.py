import uuid

from rumbo.integrations.pois import PoiCategory, PoiError, get_poi_source
from rumbo.trips.models import Day
from tests.helpers.pois import _place, _setup, _stop


def _url(trip_id: str, day: Day) -> str:
    return f"/api/trips/{trip_id}/days/{day.id}/hints"


async def test_options_near_overnight_stop(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, d1 = await _setup(alice, db_session)
    a = await _place(db_session, "Evora", -7.9, 38.5)
    b = await _place(db_session, "Lagos", -8.6, 37.1)
    c = await _place(db_session, "Faro", -7.9, 37.0)
    await _stop(db_session, d0, 0, a)
    night = await _stop(db_session, d0, 1, b)
    await _stop(db_session, d0, 2, a)
    d0.overnight_stop_id = night.id
    await _stop(db_session, d1, 0, c)
    await db_session.flush()
    r = await alice.get(_url(trip_id, d0))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["anchor"]["name"] == "Lagos"
    assert {o["category"] for o in body["options"]} == {"hostel", "guest_house", "campsite"}
    assert all(abs(call[0][1] - 37.1) < 0.01 for call in source.calls)
    assert sorted(c[2][0] for c in source.calls) == sorted(
        PoiCategory(x) for x in ["hostel", "guest_house", "campsite"]
    )
    kinds = {(link["kind"], link["provider"]) for link in body["links"]}
    assert kinds == {
        ("accommodation", "hostelworld"),
        ("transport", "rome2rio"),
        ("transport", "flixbus"),
    }
    hw = next(link for link in body["links"] if link["provider"] == "hostelworld")
    assert "search_keywords=Lagos" in hw["url"] and "date_from=2026-05-01" in hw["url"]
    r2r = next(link for link in body["links"] if link["provider"] == "rome2rio")
    assert r2r["url"].endswith("/map/Lagos/Faro")


async def test_falls_back_to_last_stop(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    await _stop(db_session, d0, 1, await _place(db_session, "B", -8.0, 39.0))
    body = (await alice.get(_url(trip_id, d0))).json()
    assert body["anchor"]["name"] == "B"
    assert body["options"] and abs(source.calls[0][0][1] - 39.0) < 0.01
    # No next day stop: accommodation link only.
    assert {link["kind"] for link in body["links"]} == {"accommodation"}


async def test_empty_day_gives_empty_hints(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session)
    r = await alice.get(_url(trip_id, d0))
    assert r.status_code == 200
    assert r.json() == {"anchor": None, "options": [], "links": []}
    assert source.calls == []


async def test_without_start_date_links_have_no_dates(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session, start="")
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    body = (await alice.get(_url(trip_id, d0))).json()
    hw = next(link for link in body["links"] if link["provider"] == "hostelworld")
    assert "date_from" not in hw["url"]


async def test_second_request_is_cached(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    await alice.get(_url(trip_id, d0))
    n = len(source.calls)
    await alice.get(_url(trip_id, d0))
    assert n == 3 and len(source.calls) == n


async def test_provider_failure_is_502_and_foreign_day_404(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    source.error = PoiError("down")
    assert (await alice.get(_url(trip_id, d0))).status_code == 502
    other = f"/api/trips/{trip_id}/days/{uuid.uuid4()}/hints"
    assert (await alice.get(other)).status_code == 404


async def test_other_users_trip_is_404(make_actor, source, db_session) -> None:  # type: ignore[no-untyped-def]
    alice = await make_actor("alice@example.com")
    bob = await make_actor("bob@example.com")
    bob.app.dependency_overrides[get_poi_source] = lambda: source
    trip_id, d0, _ = await _setup(alice, db_session)
    assert (await bob.get(_url(trip_id, d0))).status_code == 404


async def test_cached_hints_skip_poi_rate_limit(alice, source, db_session, settings) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    assert (await alice.get(_url(trip_id, d0))).status_code == 200  # warms the cache (1 hit)
    for _ in range(settings.poi_rate_limit + 5):
        assert (await alice.get(_url(trip_id, d0))).status_code == 200
    # The shared search budget is still almost whole: 29 more nearby searches are allowed.
    for i in range(settings.poi_rate_limit - 1):
        r = await alice.get(f"/api/places/nearby?near=-9.{i},38.7&category=campsite")
        assert r.status_code == 200, i


async def test_uncached_hints_are_rate_limited(alice, source, db_session, settings) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, d1 = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    await _stop(db_session, d1, 0, await _place(db_session, "B", -8.0, 39.0))
    for i in range(settings.poi_rate_limit):
        r = await alice.get(f"/api/places/nearby?near=-9.{i},38.7&category=campsite")
        assert r.status_code == 200
    r = await alice.get(_url(trip_id, d0))
    assert r.status_code == 429
    assert source.calls and all(c[2] == [PoiCategory.CAMPSITE] for c in source.calls)
