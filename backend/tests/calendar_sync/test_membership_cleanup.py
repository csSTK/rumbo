import uuid

from sqlalchemy import func, select, text

from rumbo.auth.models import User
from rumbo.calendar_sync.models import CalendarAccount, CalendarEventMap, TripCalendarLink
from tests.helpers.trips import _trip


async def _uid(db, email: str) -> uuid.UUID:  # type: ignore[no-untyped-def]
    uid = await db.scalar(select(User.id).where(User.email == email))
    assert uid is not None
    return uid


async def _link(db, trip: str, email: str) -> TripCalendarLink:  # type: ignore[no-untyped-def]
    uid = await _uid(db, email)
    account = await db.scalar(select(CalendarAccount).where(CalendarAccount.user_id == uid))
    if account is None:
        account = CalendarAccount(
            user_id=uid, provider="caldav", credentials_encrypted="x", hint="h", caldav_url="u"
        )
        db.add(account)
        await db.flush()
    link = TripCalendarLink(
        trip_id=uuid.UUID(trip), user_id=uid, account_id=account.id, calendar_id="c"
    )
    db.add(link)
    await db.flush()
    db.add(
        CalendarEventMap(
            link_id=link.id,
            subject_kind="day",
            subject_id=uuid.uuid4(),
            rumbo_id=f"day:{uuid.uuid4()}",
            remote_id="r",
            content_hash="h",
        )
    )
    await db.commit()
    return link


async def _state(db, email: str) -> tuple[str, list[str]]:  # type: ignore[no-untyped-def]
    await db.rollback()
    uid = await _uid(db, email)
    link = await db.scalar(select(TripCalendarLink).where(TripCalendarLink.user_id == uid))
    assert link is not None
    states = list(
        await db.scalars(select(CalendarEventMap.state).where(CalendarEventMap.link_id == link.id))
    )
    return link.status, states


async def _setup(make_actor, db):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner)
    member = await make_actor("member@example.com")
    assert (await owner.invite(tid, "member@example.com", "editor")).status_code == 201
    await _link(db, tid, "owner@example.com")
    await _link(db, tid, "member@example.com")
    return owner, member, tid


async def test_removing_a_member_queues_only_their_link_for_cleanup(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, member, tid = await _setup(make_actor, db_session)
    uid = await _uid(db_session, "member@example.com")
    assert (await owner.delete(f"/api/trips/{tid}/members/{uid}")).status_code == 204
    assert await _state(db_session, "member@example.com") == ("removing", ["delete_remote"])
    assert await _state(db_session, "owner@example.com") == ("active", ["synced"])


async def test_leaving_the_trip_queues_the_leavers_link(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, member, tid = await _setup(make_actor, db_session)
    uid = await _uid(db_session, "member@example.com")
    assert (await member.delete(f"/api/trips/{tid}/members/{uid}")).status_code == 204
    assert await _state(db_session, "member@example.com") == ("removing", ["delete_remote"])
    assert await _state(db_session, "owner@example.com") == ("active", ["synced"])


async def test_role_change_to_viewer_keeps_the_link(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, member, tid = await _setup(make_actor, db_session)
    uid = await _uid(db_session, "member@example.com")
    r = await owner.patch(f"/api/trips/{tid}/members/{uid}", {"role": "viewer"})
    assert r.status_code == 200, r.text
    assert await _state(db_session, "member@example.com") == ("active", ["synced"])


async def test_deleting_the_trip_queues_every_link_for_cleanup(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, member, tid = await _setup(make_actor, db_session)
    assert (await owner.delete(f"/api/trips/{tid}")).status_code == 204
    for email in ("owner@example.com", "member@example.com"):
        assert await _state(db_session, email) == ("removing", ["delete_remote"])


async def test_removing_the_trip_row_leaves_no_orphan_link_or_map_rows(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    _, _, tid = await _setup(make_actor, db_session)
    await db_session.execute(text("DELETE FROM trips WHERE id = :t"), {"t": tid})
    await db_session.commit()
    for model in (TripCalendarLink, CalendarEventMap):
        assert await db_session.scalar(select(func.count()).select_from(model)) == 0
