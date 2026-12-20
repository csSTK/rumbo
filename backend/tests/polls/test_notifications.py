"""poll close -> `poll_closed` notification for every member except the closer."""

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.notifications.models import Notification
from rumbo.notifications.texts import safe_path
from tests.polls.test_api import _opt, _poll, _setup


async def _rows(db: AsyncSession, kind: str = "poll_closed") -> list[Notification]:
    return list((await db.scalars(select(Notification).where(Notification.kind == kind))).all())


async def _uid(db: AsyncSession, email: str) -> uuid.UUID:
    return await db.scalar(select(User.id).where(User.email == email))  # type: ignore[return-value]


async def test_close_notifies_every_member_except_the_closer(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    poll = await _poll(a, t, ps[:2])
    assert (await e.post(f"/api/trips/{t}/polls/{poll['id']}/close", {})).status_code == 200
    rows = await _rows(db_session)
    assert {r.user_id for r in rows} == {
        await _uid(db_session, "a@example.com"),
        await _uid(db_session, "v@example.com"),
    }
    assert len(rows) == 2
    for r in rows:
        assert str(r.trip_id) == t
        assert r.payload == {"trip": "Portugal", "url": f"/trips/{t}"}


async def test_close_with_winner_notifies_members(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.helpers.trips import _day

    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2], day_id=day["id"])
    r = await a.post(
        f"/api/trips/{t}/polls/{poll['id']}/close",
        {"add_winner_to_day": True, "option_id": _opt(poll, ps[0]), "day_id": day["id"]},
    )
    assert r.status_code == 200, r.text
    assert len(await _rows(db_session)) == 2  # e and v, not the closer a


async def test_no_notification_when_close_fails(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    poll = await _poll(a, t, ps[:2])
    pu = f"/api/trips/{t}/polls/{poll['id']}/close"
    bad = await a.post(pu, {"add_winner_to_day": True, "day_id": str(uuid.uuid4())})
    assert bad.status_code == 422
    assert (await v.post(pu, {})).status_code == 403
    assert (await o.post(pu, {})).status_code == 404
    assert await _rows(db_session) == []
    assert (await a.post(pu, {})).status_code == 200
    assert (await a.post(pu, {})).status_code == 409  # already closed: no second round
    assert len(await _rows(db_session)) == 2


async def test_create_notifies_every_other_member_not_the_creator(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    await _poll(e, t, ps[:2])
    rows = await _rows(db_session, "poll_started")
    # Viewers can list and read polls (they just cannot vote), so they are told too;
    # the outsider o is not a member and the creator e is skipped.
    assert {r.user_id for r in rows} == {
        await _uid(db_session, "a@example.com"),
        await _uid(db_session, "v@example.com"),
    }
    assert len(rows) == 2
    for r in rows:
        assert str(r.trip_id) == t
        assert r.payload == {"trip": "Portugal", "url": f"/trips/{t}"}
    assert await _rows(db_session) == []  # no poll_closed


async def test_no_notification_when_create_fails(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/polls"
    assert (await a.post(url, {"question": "Q?", "place_ids": ps[:1]})).status_code == 422
    assert (await v.post(url, {"question": "Q?", "place_ids": ps[:2]})).status_code == 403
    assert (await o.post(url, {"question": "Q?", "place_ids": ps[:2]})).status_code == 404
    assert await _rows(db_session, "poll_started") == []


async def test_day_poll_started_links_to_its_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.helpers.trips import _day

    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    await _poll(e, t, ps[:2], day_id=day["id"])
    rows = await _rows(db_session, "poll_started")
    assert len(rows) == 2
    for r in rows:
        assert r.payload == {"trip": "Portugal", "url": f"/trips/{t}?day={day['id']}"}


async def test_day_poll_closed_links_to_its_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.helpers.trips import _day

    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2], day_id=day["id"])
    assert (await e.post(f"/api/trips/{t}/polls/{poll['id']}/close", {})).status_code == 200
    rows = await _rows(db_session)
    assert len(rows) == 2
    for r in rows:
        assert r.payload == {"trip": "Portugal", "url": f"/trips/{t}?day={day['id']}"}


async def test_trip_wide_poll_closed_into_a_day_links_to_that_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.helpers.trips import _day

    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2])  # trip-wide: no day_id of its own
    r = await a.post(
        f"/api/trips/{t}/polls/{poll['id']}/close",
        {"add_winner_to_day": True, "option_id": _opt(poll, ps[0]), "day_id": day["id"]},
    )
    assert r.status_code == 200, r.text
    rows = await _rows(db_session)
    assert len(rows) == 2  # e and v, not the closer a
    for row in rows:
        assert row.payload == {"trip": "Portugal", "url": f"/trips/{t}?day={day['id']}"}


async def test_trip_wide_poll_notifications_keep_the_trip_url(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    poll = await _poll(a, t, ps[:2])
    assert (await e.post(f"/api/trips/{t}/polls/{poll['id']}/close", {})).status_code == 200
    rows = await _rows(db_session, "poll_started") + await _rows(db_session)
    assert len(rows) == 4
    for r in rows:
        assert r.payload["url"] == f"/trips/{t}"


def test_safe_path_keeps_the_day_query_string() -> None:
    assert safe_path("/trips/abc?day=def") == "/trips/abc?day=def"
