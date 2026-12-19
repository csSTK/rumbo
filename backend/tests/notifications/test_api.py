import uuid

from sqlalchemy import select

from rumbo.config import get_settings
from rumbo.notifications.models import Notification, PushSubscription
from rumbo.notifications.service import create_notification

EP = "https://fcm.googleapis.com/fcm/send/"


def sub(n: int = 1) -> dict[str, object]:
    return {"endpoint": f"{EP}{n}", "keys": {"p256dh": "p", "auth": "a"}}


async def unsub(actor, endpoint: str):  # type: ignore[no-untyped-def]
    return await actor.client.request(
        "DELETE", "/api/push/subscriptions", json={"endpoint": endpoint}, headers=actor._headers()
    )


async def _user_id(actor):  # type: ignore[no-untyped-def]
    return uuid.UUID((await actor.get("/api/auth/me")).json()["id"])


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.get("/api/push/public-key")).status_code == 401
    assert (await client.get("/api/notifications")).status_code == 401


async def test_public_key_configured(make_actor, settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = (await a.get("/api/push/public-key")).json()
    assert body == {
        "configured": True,
        "public_key": settings.vapid_public_key,
        "native": {"android": False, "ios": False},
    }


async def test_not_configured_blocks_subscribe(make_actor, settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    bare = settings.model_copy(update={"vapid_public_key": None})
    a.app.dependency_overrides[get_settings] = lambda: bare  # type: ignore[attr-defined]
    assert (await a.get("/api/push/public-key")).json() == {
        "configured": False,
        "public_key": None,
        "native": {"android": False, "ios": False},
    }
    r = await a.post("/api/push/subscriptions", sub())
    assert r.status_code == 503
    assert r.json()["code"] == "push_not_configured"


async def test_subscribe_returns_no_secrets_and_is_idempotent(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r1 = await a.post("/api/push/subscriptions", sub())
    r2 = await a.post("/api/push/subscriptions", sub())
    assert r1.status_code == 201, r1.text
    assert r2.status_code == 201
    assert r1.json()["id"] == r2.json()["id"]
    assert "endpoint" not in r1.json()
    assert "p256dh" not in r1.text


async def test_rejects_non_https_endpoint(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    for bad in (
        "http://fcm.googleapis.com/x",
        "https://u:p@fcm.googleapis.com/x",
        "nonsense",
    ):
        r = await a.post(
            "/api/push/subscriptions", {"endpoint": bad, "keys": {"p256dh": "p", "auth": "a"}}
        )
        assert r.status_code == 422, bad


async def test_endpoint_moves_to_the_new_user(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy import select

    from rumbo.notifications.models import PushSubscription

    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    assert (await a.post("/api/push/subscriptions", sub())).status_code == 201
    assert (await b.post("/api/push/subscriptions", sub())).status_code == 201
    rows = (await db_session.scalars(select(PushSubscription))).all()
    assert len(rows) == 1
    assert rows[0].user_id == await _user_id(b)


async def test_unsubscribe_only_removes_own(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy import select

    from rumbo.notifications.models import PushSubscription

    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await a.post("/api/push/subscriptions", sub())
    assert (await unsub(b, f"{EP}1")).status_code == 204
    assert len((await db_session.scalars(select(PushSubscription))).all()) == 1
    assert (await unsub(a, f"{EP}1")).status_code == 204
    assert (await db_session.scalars(select(PushSubscription))).all() == []
    assert (await unsub(a, f"{EP}1")).status_code == 204  # idempotent


async def test_device_cap_drops_the_oldest(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import select, update

    from rumbo.notifications.models import PushSubscription

    a = await make_actor("a@example.com")
    for n in range(10):
        assert (await a.post("/api/push/subscriptions", sub(n))).status_code == 201
    # Distinct, ordered creation times (all rows share the transaction's now()).
    for n in range(10):
        await db_session.execute(
            update(PushSubscription)
            .where(PushSubscription.endpoint == f"{EP}{n}")
            .values(created_at=datetime(2026, 1, 1, tzinfo=UTC) + timedelta(minutes=n))
        )
    assert (await a.post("/api/push/subscriptions", sub(10))).status_code == 201
    endpoints = set((await db_session.scalars(select(PushSubscription.endpoint))).all())
    assert len(endpoints) == 10
    assert f"{EP}0" not in endpoints
    assert f"{EP}10" in endpoints
    # Re-subscribing an existing endpoint at the cap evicts nothing.
    assert (await a.post("/api/push/subscriptions", sub(5))).status_code == 201
    assert len((await db_session.scalars(select(PushSubscription.endpoint))).all()) == 10


async def test_list_read_state_and_isolation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    uid_a, uid_b = await _user_id(a), await _user_id(b)
    n1 = create_notification(db_session, uid_a, "settle_up", None, {"url": "/x"})
    n2 = create_notification(db_session, uid_a, "poll_closed", None, {})
    nb = create_notification(db_session, uid_b, "trip_invite", None, {})
    await db_session.flush()
    from datetime import UTC, datetime, timedelta

    n1.created_at = datetime(2026, 1, 1, tzinfo=UTC)
    n2.created_at = n1.created_at + timedelta(hours=1)
    await db_session.flush()

    page = (await a.get("/api/notifications")).json()
    assert [i["id"] for i in page["items"]] == [str(n2.id), str(n1.id)]
    assert page["unread_count"] == 2
    assert page["has_more"] is False
    assert set(page["items"][0]) == {"id", "kind", "trip_id", "payload", "read_at", "created_at"}
    assert page["items"][1]["payload"] == {"url": "/x"}

    paged = (await a.get("/api/notifications?limit=1&offset=1")).json()
    assert [i["id"] for i in paged["items"]] == [str(n1.id)]
    assert paged["has_more"] is False
    assert (await a.get("/api/notifications?limit=1")).json()["has_more"] is True

    assert (await b.post(f"/api/notifications/{n1.id}/read")).status_code == 404
    assert (await a.post(f"/api/notifications/{nb.id}/read")).status_code == 404
    assert (await a.post(f"/api/notifications/{uuid.uuid4()}/read")).status_code == 404

    r = await a.post(f"/api/notifications/{n1.id}/read")
    assert r.status_code == 200
    assert r.json()["read_at"] is not None
    first = r.json()["read_at"]
    assert (await a.post(f"/api/notifications/{n1.id}/read")).json()["read_at"] == first
    assert (await a.get("/api/notifications")).json()["unread_count"] == 1

    assert (await a.post("/api/notifications/read-all")).status_code == 204
    assert (await a.get("/api/notifications")).json()["unread_count"] == 0
    # b's notification untouched by a's read-all
    assert (await b.get("/api/notifications")).json()["unread_count"] == 1
    row = await db_session.get(Notification, nb.id)
    assert row is not None and row.read_at is None


async def test_create_notification_does_not_commit(db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.auth.models import User

    user = User(email="c@example.com")
    db_session.add(user)
    await db_session.flush()
    n = create_notification(db_session, user.id, "settle_up", None, {"url": "/t"})
    assert n in db_session.new
    assert n.payload == {"url": "/t"}


async def test_mutating_endpoints_require_csrf(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    nid = uuid.uuid4()
    for method, url, body in (
        ("POST", "/api/push/subscriptions", sub()),
        ("DELETE", "/api/push/subscriptions", {"endpoint": f"{EP}1"}),
        ("POST", "/api/notifications/read-all", None),
        ("POST", f"/api/notifications/{nid}/read", None),
    ):
        r = await a.client.request(method, url, json=body)
        assert r.status_code == 403, (method, url)


async def test_subscribe_is_rate_limited_per_user(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    codes = [(await a.post("/api/push/subscriptions", sub(i))).status_code for i in range(21)]
    assert codes[:20] == [201] * 20
    r = await a.post("/api/push/subscriptions", sub(99))
    assert r.status_code == 429
    assert r.headers["Retry-After"] == "3600"
    assert (await b.post("/api/push/subscriptions", sub(1))).status_code == 201


async def test_rejects_endpoints_of_unknown_push_services(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    for bad in (
        "https://push.example.com/send/1",
        "https://169.254.169.254/latest",
        "https://fcm.googleapis.com.evil.example/x",
        "https://attacker.example/collect",
    ):
        r = await a.post(
            "/api/push/subscriptions", {"endpoint": bad, "keys": {"p256dh": "p", "auth": "a"}}
        )
        assert r.status_code == 422, bad
        assert "known push service" in r.json()["message"]
    assert (await db_session.scalars(select(PushSubscription))).all() == []


async def test_accepts_endpoints_of_the_known_push_services(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    for good in (
        "https://fcm.googleapis.com/fcm/send/1",
        "https://updates.push.services.mozilla.com/wpush/v2/1",
        "https://web.push.apple.com/1",
        "https://wns2-par02p.notify.windows.com/w/?token=1",
    ):
        r = await a.post(
            "/api/push/subscriptions", {"endpoint": good, "keys": {"p256dh": "p", "auth": "a"}}
        )
        assert r.status_code == 201, good
