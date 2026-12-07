import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.calendar_feeds import service
from rumbo.calendar_feeds.models import CalendarFeed
from rumbo.common.auth import hash_token
from rumbo.trips.models import Trip
from tests.helpers.trips import _trip


async def _uid(db: AsyncSession, email: str) -> uuid.UUID:
    uid = await db.scalar(select(User.id).where(User.email == email))
    assert uid is not None
    return uid


def _token(url: str) -> str:
    assert url.startswith("https://app.test/api/calendar/")
    assert url.endswith(".ics")
    return url.removeprefix("https://app.test/api/calendar/").removesuffix(".ics")


async def _active(db: AsyncSession, trip: str, user: uuid.UUID) -> list[CalendarFeed]:
    await db.rollback()
    rows = await db.scalars(
        select(CalendarFeed).where(
            CalendarFeed.trip_id == uuid.UUID(trip),
            CalendarFeed.user_id == user,
            CalendarFeed.revoked_at.is_(None),
        )
    )
    return list(rows)


async def test_requires_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    a.client.cookies.clear()
    assert (await a.client.get(f"/api/trips/{tid}/calendar-feed")).status_code == 401
    assert (await a.client.post(f"/api/trips/{tid}/calendar-feed")).status_code == 401


@pytest.mark.parametrize("role", ["owner", "editor", "viewer"])
async def test_every_role_creates_reads_rotates_and_revokes_own_feed(
    make_actor, db_session, role
) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner)
    me = owner
    if role != "owner":
        me = await make_actor("me@example.com")
        assert (await owner.invite(tid, "me@example.com", role)).status_code == 201
    url = f"/api/trips/{tid}/calendar-feed"

    r = await me.get(url)
    assert r.status_code == 200 and r.json() == {"active": False, "created_at": None}

    r = await me.post(url)
    assert r.status_code == 201, r.text
    first = _token(r.json()["url"])
    assert len(first) >= 43 and r.json()["created_at"]

    r = await me.get(url)
    assert r.json()["active"] is True and r.json()["created_at"]
    assert "url" not in r.json() and "token" not in r.json()
    assert first not in r.text

    r = await me.post(url)
    second = _token(r.json()["url"])
    assert second != first

    uid = await _uid(db_session, me.email)
    await db_session.rollback()
    rows = list(
        await db_session.scalars(select(CalendarFeed).where(CalendarFeed.trip_id == uuid.UUID(tid)))
    )
    assert len(rows) == 2
    assert [r.revoked_at is None for r in rows if r.token_hash == hash_token(first)] == [False]
    assert len(await _active(db_session, tid, uid)) == 1

    assert (await me.delete(url)).status_code == 204
    assert (await me.delete(url)).status_code == 204
    assert (await me.get(url)).json()["active"] is False
    assert await _active(db_session, tid, uid) == []


async def test_stores_only_the_hash_of_the_token(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    token = _token((await a.post(f"/api/trips/{tid}/calendar-feed")).json()["url"])
    await db_session.rollback()
    dump = await db_session.execute(text("SELECT row_to_json(f)::text FROM calendar_feeds f"))
    assert all(token not in row[0] for row in dump)
    row = await db_session.scalar(select(CalendarFeed))
    assert row is not None and row.token_hash == hash_token(token)


async def test_public_url_has_no_double_slash(make_actor, settings) -> None:  # type: ignore[no-untyped-def]
    settings.public_app_url = "https://rumbo.example/"
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    url = (await a.post(f"/api/trips/{tid}/calendar-feed")).json()["url"]
    assert url.startswith("https://rumbo.example/api/calendar/")


async def test_non_member_gets_404(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    out = await make_actor("out@example.com")
    tid = await _trip(a)
    url = f"/api/trips/{tid}/calendar-feed"
    assert (await out.get(url)).status_code == 404
    assert (await out.post(url)).status_code == 404
    assert (await out.delete(url)).status_code == 404


async def test_member_cannot_see_or_revoke_another_members_feed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    await a.invite(tid, "b@example.com", "viewer")
    url = f"/api/trips/{tid}/calendar-feed"
    await b.post(url)
    assert (await a.get(url)).json()["active"] is False
    assert (await a.delete(url)).status_code == 204
    assert len(await _active(db_session, tid, await _uid(db_session, "b@example.com"))) == 1
    assert (await b.get(url)).json()["active"] is True


@pytest.mark.parametrize("leave", [True, False])
async def test_leaving_or_removal_revokes_feed_and_rejoining_keeps_it_revoked(
    make_actor, db_session, leave
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    await a.invite(tid, "b@example.com", "editor")
    url = f"/api/trips/{tid}/calendar-feed"
    token = _token((await b.post(url)).json()["url"])
    bid = await _uid(db_session, "b@example.com")
    remover = b if leave else a
    assert (await remover.delete(f"/api/trips/{tid}/members/{bid}")).status_code == 204
    assert await _active(db_session, tid, bid) == []
    assert await service.resolve_feed(db_session, token) is None

    await a.invite(tid, "b@example.com", "editor")
    assert (await b.get(url)).json()["active"] is False
    assert await service.resolve_feed(db_session, token) is None


async def test_resolve_feed_accepts_active_and_rejects_the_rest(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    url = f"/api/trips/{tid}/calendar-feed"
    token = _token((await a.post(url)).json()["url"])
    aid = await _uid(db_session, "a@example.com")

    resolved = await service.resolve_feed(db_session, token)
    assert resolved is not None
    assert (resolved.trip_id, resolved.user_id) == (uuid.UUID(tid), aid)
    assert await service.resolve_feed(db_session, "nope") is None

    trip = await db_session.get(Trip, uuid.UUID(tid))
    assert trip is not None
    trip.deleted_at = datetime.now(UTC)
    await db_session.commit()
    assert await service.resolve_feed(db_session, token) is None
    trip.deleted_at = None
    await db_session.commit()
    assert await service.resolve_feed(db_session, token) is not None

    await a.delete(url)
    assert await service.resolve_feed(db_session, token) is None


async def test_resolve_feed_rejects_a_user_who_is_no_longer_a_member(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    token = _token((await a.post(f"/api/trips/{tid}/calendar-feed")).json()["url"])
    await db_session.execute(text("DELETE FROM trip_members"))
    await db_session.commit()
    assert await service.resolve_feed(db_session, token) is None


async def test_post_without_csrf_header_is_refused_and_creates_nothing(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    uid = await _uid(db_session, "a@example.com")
    url = f"/api/trips/{tid}/calendar-feed"

    assert (await a.client.post(url)).status_code == 403
    assert await _active(db_session, tid, uid) == []

    token = _token((await a.post(url)).json()["url"])
    assert (await a.client.post(url)).status_code == 403
    active = await _active(db_session, tid, uid)
    assert [f.token_hash for f in active] == [hash_token(token)]


async def test_delete_without_csrf_header_is_refused_and_keeps_the_feed(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    uid = await _uid(db_session, "a@example.com")
    url = f"/api/trips/{tid}/calendar-feed"
    token = _token((await a.post(url)).json()["url"])

    assert (await a.client.delete(url)).status_code == 403
    active = await _active(db_session, tid, uid)
    assert [f.token_hash for f in active] == [hash_token(token)]
    assert (await a.get(url)).json()["active"] is True
