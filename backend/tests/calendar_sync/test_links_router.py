import asyncio
import uuid
from datetime import date

import pytest
from pydantic import SecretStr
from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.calendar_sync import accounts
from rumbo.calendar_sync.models import CalendarAccount, CalendarEventMap, TripCalendarLink
from rumbo.integrations.calendar.base import CalendarEvent, CalendarInfo
from rumbo.integrations.calendar.fake import FakeCalendarProvider
from tests.calendar_sync.conftest import FakeProviders, use_providers
from tests.helpers.trips import _trip


def url(trip: str) -> str:
    return f"/api/trips/{trip}/calendar-link"


async def put(actor, trip: str, calendar_id: str):  # type: ignore[no-untyped-def]
    return await actor.client.put(
        url(trip), json={"calendar_id": calendar_id}, headers=actor._headers()
    )


async def connect(actor, db, *, status: str = "active") -> CalendarAccount:  # type: ignore[no-untyped-def]
    uid = await db.scalar(select(User.id).where(User.email == actor.email))
    account = CalendarAccount(
        user_id=uid,
        provider="caldav",
        credentials_encrypted=accounts.encrypt_caldav_credentials("u", SecretStr("pw")),
        hint="u@dav.example.com",
        caldav_url="https://dav.example.com/",
        status=status,
    )
    db.add(account)
    await db.commit()
    return account


@pytest.fixture
def providers() -> FakeProviders:
    p = FakeProviders()
    p.calendar = FakeCalendarProvider(
        [
            CalendarInfo(id="cal-a", name="Holidays", primary=True),
            CalendarInfo(id="cal-b", name="Work"),
            CalendarInfo(id="ro", name="Shared", writable=False),
        ]
    )
    return p


async def _links(db) -> list[TripCalendarLink]:  # type: ignore[no-untyped-def]
    await db.rollback()
    return list((await db.scalars(select(TripCalendarLink))).all())


@pytest.mark.parametrize("role", ["owner", "editor", "viewer"])
async def test_every_role_enables_a_link_for_itself(
    make_actor, db_session, providers, role
) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner)
    me = owner
    if role != "owner":
        me = await make_actor("me@example.com")
        assert (await owner.invite(tid, "me@example.com", role)).status_code == 201
    use_providers(me, providers)
    await connect(me, db_session)

    r = await me.get(url(tid))
    assert r.status_code == 200 and r.json()["enabled"] is False

    r = await put(me, tid, "cal-a")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["enabled"] is True and body["status"] == "active"
    assert body["calendar_name"] == "Holidays" and body["calendar_id"] == "cal-a"
    assert body["last_pushed_at"] is None and body["last_pulled_at"] is None
    assert (await me.get(url(tid))).json()["calendar_name"] == "Holidays"
    # Putting the same calendar again keeps the one row.
    assert (await put(me, tid, "cal-a")).status_code == 200
    assert len(await _links(db_session)) == 1


async def test_non_member_gets_404_and_no_row(make_actor, db_session, providers) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner)
    stranger = await make_actor("stranger@example.com")
    use_providers(stranger, providers)
    await connect(stranger, db_session)
    assert (await stranger.get(url(tid))).status_code == 404
    assert (await put(stranger, tid, "cal-a")).status_code == 404
    assert (await stranger.delete(url(tid))).status_code == 404
    assert await _links(db_session) == []
    # The 404 comes from trip scoping, not a missing route: once invited, the same calls work.
    assert (await owner.invite(tid, "stranger@example.com", "viewer")).status_code == 201
    assert (await stranger.get(url(tid))).status_code == 200
    assert (await put(stranger, tid, "cal-a")).status_code == 200
    assert (await stranger.delete(url(tid))).status_code == 204


async def test_a_member_never_sees_another_members_link(make_actor, db_session, providers) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner)
    other = await make_actor("other@example.com")
    assert (await owner.invite(tid, "other@example.com", "editor")).status_code == 201
    for a in (owner, other):
        use_providers(a, providers)
        await connect(a, db_session)
    assert (await put(owner, tid, "cal-a")).status_code == 200
    assert (await other.get(url(tid))).json() == {
        "enabled": False,
        "calendar_id": None,
        "calendar_name": None,
        "status": None,
        "last_pushed_at": None,
        "last_pulled_at": None,
        "error": None,
    }
    assert (await other.delete(url(tid))).status_code == 204
    assert (await owner.get(url(tid))).json()["status"] == "active"


async def test_unknown_or_read_only_calendar_is_rejected_with_a_code(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    use_providers(a, providers)
    await connect(a, db_session)
    for calendar_id in ("nope", "ro"):
        r = await put(a, tid, calendar_id)
        assert r.status_code == 422 and r.json()["code"] == "unknown_calendar"
    assert await _links(db_session) == []


async def test_enabling_without_an_account_is_409_with_a_code(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    use_providers(a, providers)
    r = await put(a, tid, "cal-a")
    assert r.status_code == 409 and r.json()["code"] == "no_calendar_account"
    assert await _links(db_session) == []


async def test_enabling_with_an_account_that_needs_reconnecting_is_409(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    use_providers(a, providers)
    await connect(a, db_session, status="reconnect_needed")
    r = await put(a, tid, "cal-a")
    assert r.status_code == 409 and r.json()["code"] == "calendar_reconnect_needed"


async def test_another_calendar_requires_disabling_first(make_actor, db_session, providers) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    use_providers(a, providers)
    await connect(a, db_session)
    assert (await put(a, tid, "cal-a")).status_code == 200
    r = await put(a, tid, "cal-b")
    assert r.status_code == 409 and r.json()["code"] == "calendar_change_requires_disable"
    assert (await a.delete(url(tid))).status_code == 204
    r = await put(a, tid, "cal-a")
    assert r.status_code == 409 and r.json()["code"] == "calendar_link_removing"


async def test_delete_is_idempotent_and_queues_the_remote_cleanup(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    use_providers(a, providers)
    await connect(a, db_session)
    assert (await a.delete(url(tid))).status_code == 204  # nothing to disable
    assert await _links(db_session) == []
    assert (await put(a, tid, "cal-a")).status_code == 200
    [link] = await _links(db_session)
    db_session.add(
        CalendarEventMap(
            link_id=link.id,
            subject_kind="day",
            subject_id=uuid.uuid4(),
            rumbo_id="day:x",
            remote_id="r1",
            content_hash="h",
        )
    )
    await db_session.commit()

    for _ in range(2):
        assert (await a.delete(url(tid))).status_code == 204
        body = (await a.get(url(tid))).json()
        assert body["status"] == "removing" and body["enabled"] is False
    await db_session.rollback()
    assert (await db_session.scalar(select(CalendarEventMap.state))) == "delete_remote"


async def test_requires_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    a.client.cookies.clear()
    assert (await a.client.get(url(tid))).status_code == 401
    assert (await text_free_put(a, tid)).status_code in (401, 403)


async def text_free_put(a, tid):  # type: ignore[no-untyped-def]
    return await a.client.put(url(tid), json={"calendar_id": "x"})


async def test_two_concurrent_first_enables_both_succeed_with_one_row(
    database_url: str, providers: FakeProviders, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both callers read 'no link yet' before either inserts (forced with events)."""
    from sqlalchemy import delete, func
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from sqlalchemy.pool import NullPool

    from rumbo.calendar_sync import links
    from rumbo.trips.models import Trip

    engine = create_async_engine(database_url, poolclass=NullPool)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as db:
        user = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
        trip = Trip(title="T", travel_style="road_trip")
        db.add_all([user, trip])
        await db.flush()
        db.add(
            CalendarAccount(
                user_id=user.id,
                provider="caldav",
                credentials_encrypted=accounts.encrypt_caldav_credentials("u", SecretStr("pw")),
                hint="u@dav.example.com",
                caldav_url="https://dav.example.com/",
                status="active",
            )
        )
        await db.commit()
        uid, tid = user.id, trip.id

    real = links.get_link
    arrived = 0
    both = asyncio.Event()

    async def gated(db, trip_id, user_id):  # type: ignore[no-untyped-def]
        nonlocal arrived
        link = await real(db, trip_id, user_id)
        arrived += 1
        if arrived == 2:
            both.set()
        if arrived <= 2:
            await both.wait()  # neither has inserted yet
        return link

    monkeypatch.setattr(links, "get_link", gated)

    async def call() -> TripCalendarLink:
        async with factory() as db:
            async with asyncio.timeout(30):
                return await links.enable(db, tid, uid, "cal-a", providers)  # type: ignore[arg-type]

    try:
        first, second = await asyncio.gather(call(), call())
        assert first.calendar_id == second.calendar_id == "cal-a"
        async with factory() as db:
            count = await db.scalar(
                select(func.count())
                .select_from(TripCalendarLink)
                .where(TripCalendarLink.trip_id == tid)
            )
        assert count == 1
    finally:
        async with factory() as db:
            await db.execute(delete(Trip).where(Trip.id == tid))
            await db.execute(delete(User).where(User.id == uid))
            await db.commit()
        await engine.dispose()


async def test_get_returns_the_stored_link_error(make_actor, db_session, providers) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner)
    use_providers(owner, providers)
    await connect(owner, db_session)
    assert (await put(owner, tid, "cal-a")).status_code == 200
    assert (await owner.get(url(tid))).json()["error"] is None
    (link,) = await _links(db_session)
    link.error_code = "calendar_gone"
    link.failure_count = 2
    await db_session.commit()
    body = (await asyncio.wait_for(owner.get(url(tid)), 30)).json()
    assert body["error"] == "calendar_gone" and body["enabled"] is True
    assert "failure_count" not in body and "next_allowed_at" not in body


async def test_second_member_cannot_link_a_calendar_that_already_receives_the_trip(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    b = await make_actor("b@example.com")
    assert (await a.invite(tid, "b@example.com", "editor")).status_code == 201
    for actor in (a, b):
        use_providers(actor, providers)
        await connect(actor, db_session)
    assert (await put(a, tid, "cal-a")).status_code == 200

    # A's event exists remotely and in the event map.
    link = (await _links(db_session))[0]
    created = await providers.calendar.create_event(
        "cal-a",
        CalendarEvent(
            rumbo_id="day:x",
            title="Day 1",
            start=date(2027, 5, 1),
            end=date(2027, 5, 2),
        ),
    )
    db_session.add(
        CalendarEventMap(
            link_id=link.id,
            subject_kind="day",
            subject_id=uuid.uuid4(),
            rumbo_id="day:x",
            remote_id=created.remote_id,
            content_hash="h",
        )
    )
    await db_session.commit()

    r = await put(b, tid, "cal-a")
    assert r.status_code == 409 and r.json()["code"] == "calendar_already_linked"

    links = await _links(db_session)
    assert [lk.id for lk in links] == [link.id]
    rows = list((await db_session.scalars(select(CalendarEventMap))).all())
    assert [(m.link_id, m.state) for m in rows] == [(link.id, "synced")]
    assert [e.remote_id for e in providers.calendar.events("cal-a")] == [created.remote_id]

    # Another calendar of the same account is still fine.
    assert (await put(b, tid, "cal-b")).status_code == 200


async def test_calendar_stays_taken_while_the_first_link_is_being_removed(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    b = await make_actor("b@example.com")
    assert (await a.invite(tid, "b@example.com", "editor")).status_code == 201
    for actor in (a, b):
        use_providers(actor, providers)
        await connect(actor, db_session)
    assert (await put(a, tid, "cal-a")).status_code == 200
    assert (await a.delete(url(tid))).status_code == 204
    r = await put(b, tid, "cal-a")
    assert r.status_code == 409 and r.json()["code"] == "calendar_already_linked"


async def test_same_calendar_for_another_trip_of_the_same_member_is_allowed(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = await _trip(a), await _trip(a)
    b = await make_actor("b@example.com")
    assert (await a.invite(t1, "b@example.com", "editor")).status_code == 201
    for actor in (a, b):
        use_providers(actor, providers)
        await connect(actor, db_session)
    assert (await put(a, t1, "cal-a")).status_code == 200
    assert (await put(a, t2, "cal-a")).status_code == 200  # own other trip
