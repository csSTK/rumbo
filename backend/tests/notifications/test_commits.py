"""get_session does not commit for the route, so every write service must. The shared test
session wraps everything in one rolled-back outer transaction (its commit only releases a
savepoint, so a fresh session on another connection would see nothing), hence persistence is
proven with a commit counter whose baseline is taken right before the call."""

import uuid
from collections.abc import Callable

import pytest

from rumbo.notifications.service import create_notification

EP = "https://fcm.googleapis.com/fcm/send/"


@pytest.fixture
def commits(db_session, monkeypatch) -> Callable[[], int]:  # type: ignore[no-untyped-def]
    count = 0
    real = db_session.commit

    async def counting() -> None:
        nonlocal count
        count += 1
        await real()

    monkeypatch.setattr(db_session, "commit", counting)
    return lambda: count


def _sub(auth: str = "a") -> dict[str, object]:
    return {"endpoint": f"{EP}1", "keys": {"p256dh": "p", "auth": auth}}


async def _unsub(actor) -> int:  # type: ignore[no-untyped-def]
    r = await actor.client.request(
        "DELETE", "/api/push/subscriptions", json={"endpoint": f"{EP}1"}, headers=actor._headers()
    )
    return r.status_code


async def test_subscribe_new_endpoint_commits(make_actor, commits) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    before = commits()
    assert (await a.post("/api/push/subscriptions", _sub())).status_code == 201
    assert commits() > before


async def test_subscribe_existing_endpoint_commits(make_actor, commits) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await a.post("/api/push/subscriptions", _sub())
    before = commits()
    assert (await a.post("/api/push/subscriptions", _sub("b"))).status_code == 201
    assert commits() > before


async def test_subscribe_endpoint_of_another_user_commits(make_actor, commits) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await a.post("/api/push/subscriptions", _sub())
    before = commits()
    assert (await b.post("/api/push/subscriptions", _sub())).status_code == 201
    assert commits() > before


async def test_unsubscribe_commits(make_actor, commits) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await a.post("/api/push/subscriptions", _sub())
    before = commits()
    assert await _unsub(a) == 204
    assert commits() > before


async def _two_notifications(a, db_session):  # type: ignore[no-untyped-def]
    uid = uuid.UUID((await a.get("/api/auth/me")).json()["id"])
    n = create_notification(db_session, uid, "settle_up", None, {})
    create_notification(db_session, uid, "poll_closed", None, {})
    await db_session.flush()
    return n


async def test_mark_read_commits(make_actor, db_session, commits) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    n = await _two_notifications(a, db_session)
    before = commits()
    assert (await a.post(f"/api/notifications/{n.id}/read")).status_code == 200
    assert commits() > before


async def test_mark_all_read_commits(make_actor, db_session, commits) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await _two_notifications(a, db_session)
    before = commits()
    assert (await a.post("/api/notifications/read-all")).status_code == 204
    assert commits() > before
