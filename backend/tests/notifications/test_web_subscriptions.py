import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update

from rumbo.auth.models import Session
from rumbo.jobs.auth_cleanup import purge_auth
from rumbo.notifications.models import PushSubscription

EP = "https://fcm.googleapis.com/fcm/send/"


def sub(n: int = 1) -> dict[str, object]:
    return {"endpoint": f"{EP}ws{n}", "keys": {"p256dh": "p", "auth": "a"}}


async def rows(db_session):  # type: ignore[no-untyped-def]
    db_session.expire_all()
    return list((await db_session.scalars(select(PushSubscription))).all())


async def check(actor, n: int = 1):  # type: ignore[no-untyped-def]
    return await actor.post("/api/push/subscriptions/check", {"endpoint": f"{EP}ws{n}"})


async def test_subscribe_binds_the_row_to_the_calling_session(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    assert (await a.post("/api/push/subscriptions", sub())).status_code == 201
    (row,) = await rows(db_session)
    session = await db_session.scalar(select(Session).where(Session.id == row.session_id))
    assert session is not None
    assert session.user_id == row.user_id


async def test_logout_removes_the_web_subscription_of_that_session_only(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    first = await make_actor("a@example.com")
    second = await make_actor("a@example.com")  # another session of the same user
    await first.post("/api/push/subscriptions", sub(1))
    await second.post("/api/push/subscriptions", sub(2))
    assert len(await rows(db_session)) == 2
    assert (await first.post("/api/auth/logout")).status_code == 204
    left = await rows(db_session)
    assert [r.endpoint for r in left] == [f"{EP}ws2"]


async def test_logout_all_removes_every_web_subscription_of_the_user(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    first = await make_actor("a@example.com")
    second = await make_actor("a@example.com")
    other = await make_actor("b@example.com")
    await first.post("/api/push/subscriptions", sub(1))
    await second.post("/api/push/subscriptions", sub(2))
    await other.post("/api/push/subscriptions", sub(3))
    assert (await first.post("/api/auth/logout-all")).status_code == 204
    assert [r.endpoint for r in await rows(db_session)] == [f"{EP}ws3"]


async def test_expired_sessions_take_their_web_subscription_with_them(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    await a.post("/api/push/subscriptions", sub())
    await db_session.execute(
        update(Session).values(expires_at=datetime.now(UTC) - timedelta(days=1))
    )
    await purge_auth(db_session, datetime.now(UTC))
    assert await rows(db_session) == []


async def test_same_browser_signing_in_again_rebinds_to_the_new_session(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    first = await make_actor("a@example.com")
    await first.post("/api/push/subscriptions", sub())
    (before,) = await rows(db_session)
    old_session = before.session_id
    second = await make_actor("a@example.com")
    assert (await second.post("/api/push/subscriptions", sub())).status_code == 201
    (after,) = await rows(db_session)
    assert after.id == before.id
    assert after.session_id != old_session
    # signing out the old session no longer deletes the browser's row
    assert (await first.post("/api/auth/logout")).status_code == 204
    assert len(await rows(db_session)) == 1


async def test_endpoint_taken_over_by_another_user_binds_to_the_new_session(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await a.post("/api/push/subscriptions", sub())
    (before,) = await rows(db_session)
    old_session = before.session_id
    await b.post("/api/push/subscriptions", sub())
    (after,) = await rows(db_session)
    assert after.session_id != old_session
    me_b = uuid.UUID((await b.get("/api/auth/me")).json()["id"])
    assert after.user_id == me_b
    # a signing out cannot remove b's row
    assert (await a.post("/api/auth/logout")).status_code == 204
    assert len(await rows(db_session)) == 1
    # b signing out does
    assert (await b.post("/api/auth/logout")).status_code == 204
    assert await rows(db_session) == []


async def test_subscribe_without_a_session_is_refused(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.post("/api/push/subscriptions", json=sub())).status_code == 401
    assert (await client.post("/api/push/subscriptions/check", json=sub())).status_code == 401


async def test_check_tells_whether_this_session_owns_the_endpoint(  # type: ignore[no-untyped-def]
    make_actor,
) -> None:
    a = await make_actor("a@example.com")
    assert (await check(a)).json() == {"subscribed": False}
    await a.post("/api/push/subscriptions", sub())
    assert (await check(a)).json() == {"subscribed": True}
    other_session = await make_actor("a@example.com")
    assert (await check(other_session)).json() == {"subscribed": False}
    b = await make_actor("b@example.com")
    assert (await check(b)).json() == {"subscribed": False}
