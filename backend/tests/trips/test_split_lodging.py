"""A lodging split by a gap: inserting a day inside its run splits it into consecutive rows, and a
trip that already has such a split (Duplicate, share-link copy, template) is still copied."""

import uuid

from sqlalchemy import select

from rumbo.integrations.routing import get_router
from rumbo.trips.models import Day, Lodging
from tests.helpers.routing import FakeRouter
from tests.helpers.trips import _day, _days
from tests.trips.test_lodgings_api import _booking, _lodging, _setup


async def _live_lodgings(db, trip_id) -> list[Lodging]:  # type: ignore[no-untyped-def]
    rows = await db.scalars(
        select(Lodging).where(
            Lodging.trip_id == uuid.UUID(str(trip_id)), Lodging.deleted_at.is_(None)
        )
    )
    return list(rows)


def _layout(days: list[dict]) -> list[int | None]:
    """Which distinct lodging (by first appearance) each day has."""
    seen: dict[str, int] = {}
    out: list[int | None] = []
    for d in days:
        lid = d["lodging_id"]
        out.append(None if lid is None else seen.setdefault(lid, len(seen)))
    return out


async def _split_trip(make_actor, db_session):  # type: ignore[no-untyped-def]
    """Days [L, L, L, -] with the middle night then cleared straight in the DB: [L, -, L, -]."""
    a, t, place, days = await _setup(make_actor, db_session)
    await _lodging(a, t, place, days[:3], notes="doorcode")
    row = await db_session.get(Day, uuid.UUID(days[1]))
    assert row is not None
    row.lodging_id = None
    await db_session.commit()
    assert _layout(await _days(a, t)) == [0, None, 0, None]
    return a, t


async def test_inserting_a_day_inside_a_lodging_splits_it_into_two_consecutive_rows(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    book = await _booking(a, t)
    lod = await _lodging(a, t, place, days[:3], notes="doorcode", booking_id=book)
    new = await _day(a, t, position=1)
    assert new["lodging_id"] is None
    after = await _days(a, t)
    assert _layout(after) == [0, None, 1, 1, None]
    first, second = after[0]["lodging_id"], after[2]["lodging_id"]
    assert first == lod["id"] and second != first
    rows = {str(r.id): r for r in await _live_lodgings(db_session, t)}
    assert set(rows) == {first, second}
    assert rows[second].place_id == rows[first].place_id and rows[second].notes == "doorcode"
    assert rows[first].booking_id is not None and rows[second].booking_id is None
    lodgings = (await a.get(f"/api/trips/{t}/lodgings")).json()
    assert {x["id"]: x["day_ids"] for x in lodgings} == {
        first: [after[0]["id"]],
        second: [after[2]["id"], after[3]["id"]],
    }


async def test_inserting_a_day_at_the_edge_or_outside_a_lodging_changes_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    await _lodging(a, t, place, days[:2])
    await _day(a, t, position=0)  # before the run
    await _day(a, t, position=3)  # right after the run
    await _day(a, t)  # at the end
    assert _layout(await _days(a, t)) == [None, 0, 0, None, None, None, None]
    assert len(await _live_lodgings(db_session, t)) == 1


async def test_duplicate_keeps_a_lodging_on_both_nights_of_a_split_lodging(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t = await _split_trip(make_actor, db_session)
    a.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await a.post(f"/api/trips/{t}/duplicate", {})
    assert r.status_code == 201, r.text
    new = r.json()["id"]
    copy = await _days(a, new)
    assert _layout(copy) == [0, None, 1, None]
    lodgings = await _live_lodgings(db_session, new)
    assert len(lodgings) == 2 and {x.notes for x in lodgings} == {"doorcode"}


async def test_share_link_copy_of_a_split_lodging_works(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _split_trip(make_actor, db_session)
    token = (await a.post(f"/api/trips/{t}/share-link")).json()["token"]
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    assert _layout(await _days(copier, r.json()["id"])) == [0, None, 1, None]


async def test_trip_from_a_template_of_a_split_lodging_works(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _split_trip(make_actor, db_session)
    a.app.dependency_overrides[get_router] = lambda: FakeRouter()
    saved = await a.post(f"/api/trips/{t}/templates", {"title": "Split"})
    assert saved.status_code == 201, saved.text
    r = await a.post(f"/api/templates/{saved.json()['id']}/trips", {})
    assert r.status_code == 201, r.text
    assert _layout(await _days(a, r.json()["id"])) == [0, None, 1, None]


async def _move(a, t, day: str, position: int):  # type: ignore[no-untyped-def]
    r = await a.patch(f"/api/trips/{t}/days/{day}", {"position": position})
    assert r.status_code == 200, r.text


async def test_moving_a_night_out_of_a_lodging_splits_it_instead_of_refusing(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    book = await _booking(a, t)
    lod = await _lodging(a, t, place, days[:3], notes="doorcode", booking_id=book)
    await _move(a, t, days[1], 3)  # the middle night goes after the free one
    after = await _days(a, t)
    assert [d["id"] for d in after] == [days[0], days[2], days[3], days[1]]
    assert _layout(after) == [0, 0, None, 1]
    assert after[0]["lodging_id"] == lod["id"]
    rows = {str(r.id): r for r in await _live_lodgings(db_session, t)}
    moved = rows[after[3]["lodging_id"]]
    assert moved.notes == "doorcode" and moved.booking_id is None
    assert rows[lod["id"]].booking_id is not None


async def test_moving_the_last_night_of_a_lodging_later_splits_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    await _lodging(a, t, place, days[:3])
    await _move(a, t, days[2], 3)
    assert _layout(await _days(a, t)) == [0, 0, None, 1]


async def test_moving_a_free_day_into_a_lodging_splits_it(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, place, days = await _setup(make_actor, db_session)
    await _lodging(a, t, place, days[:3])
    await _move(a, t, days[3], 1)
    after = await _days(a, t)
    assert _layout(after) == [0, None, 1, 1]
    assert len(await _live_lodgings(db_session, t)) == 2


async def test_moving_a_day_within_or_around_a_lodging_changes_no_lodging(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    await _lodging(a, t, place, days[:3])
    await _move(a, t, days[0], 2)  # inside the run
    await _move(a, t, days[3], 0)  # the free day to the front
    assert _layout(await _days(a, t)) == [None, 0, 0, 0]
    assert len(await _live_lodgings(db_session, t)) == 1
