"""Inviting an existing account creates one `trip_invite` notification; unknown addresses none."""

from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.notifications.models import Notification
from tests.auth.conftest import FakeMailer
from tests.trips.test_invites import _invite, _trip


async def _rows(db):  # type: ignore[no-untyped-def]
    return list(
        (await db.scalars(select(Notification).where(Notification.kind == "trip_invite"))).all()
    )


async def test_invite_of_existing_account_notifies_once(  # type: ignore[no-untyped-def]
    make_actor, db_session, mailer: FakeMailer
) -> None:
    a = await make_actor("a@example.com")
    await make_actor("known@example.com")
    tid = await _trip(a)
    assert (await _invite(a, tid, "known@example.com", "viewer")).status_code == 201
    rows = await _rows(db_session)
    assert len(rows) == 1
    known = await db_session.scalar(select(User).where(User.email == "known@example.com"))
    assert rows[0].user_id == known.id and str(rows[0].trip_id) == tid
    assert rows[0].payload == {"trip": "Portugal", "url": "/"}
    # re-inviting (even with a new role) keeps one pending invite and one notification
    assert (await _invite(a, tid, "Known@Example.com", "editor")).status_code == 201
    assert len(await _rows(db_session)) == 1


async def test_invite_of_unknown_address_creates_no_notification_and_same_answer(  # type: ignore[no-untyped-def]
    make_actor, db_session, mailer: FakeMailer
) -> None:
    a = await make_actor("a@example.com")
    await make_actor("known@example.com")
    tid = await _trip(a)
    known = await _invite(a, tid, "known@example.com", "viewer")
    unknown = await _invite(a, tid, "stranger@example.com", "viewer")
    assert known.status_code == unknown.status_code == 201
    assert set(known.json()) == set(unknown.json())
    assert len(await _rows(db_session)) == 1  # only the known one


async def test_rejected_invite_creates_no_notification(  # type: ignore[no-untyped-def]
    make_actor, db_session, mailer: FakeMailer
) -> None:
    a = await make_actor("a@example.com")
    await make_actor("known@example.com")
    tid = await _trip(a)
    assert (await _invite(a, tid, "known@example.com", "boss")).status_code == 422
    assert (await _invite(a, tid, "a@example.com", "viewer")).status_code == 409
    assert await _rows(db_session) == []
