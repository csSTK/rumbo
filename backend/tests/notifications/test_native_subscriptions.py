import logging
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, update

from rumbo.auth.models import Session
from rumbo.jobs.auth_cleanup import purge_auth
from rumbo.notifications.models import NativePushSubscription

FCM_TOKEN = "fcm-TOKEN_secret:APA91bH-x_y" + "z" * 100
APNS_TOKEN = "ab12" * 16


def _flags(*, android: bool = False, ios: bool = False):  # type: ignore[no-untyped-def]
    async def fake(_settings):  # type: ignore[no-untyped-def]
        return {"android": android, "ios": ios}

    return fake


@pytest.fixture(autouse=True)
def both_platforms(monkeypatch):  # type: ignore[no-untyped-def]
    monkeypatch.setattr(
        "rumbo.notifications.router.native_configured",
        _flags(android=True, ios=True),
    )


def body(token: str = FCM_TOKEN, platform: str = "android") -> dict[str, str]:
    return {"platform": platform, "token": token}


async def unreg(actor, token: str = FCM_TOKEN):  # type: ignore[no-untyped-def]
    return await actor.client.request(
        "DELETE",
        "/api/push/native-subscriptions",
        json={"token": token},
        headers=actor._headers(),
    )


async def rows(db_session):  # type: ignore[no-untyped-def]
    db_session.expire_all()
    return list((await db_session.scalars(select(NativePushSubscription))).all())


async def _user_id(actor):  # type: ignore[no-untyped-def]
    return uuid.UUID((await actor.get("/api/auth/me")).json()["id"])


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    r = await client.post("/api/push/native-subscriptions", json=body())
    assert r.status_code == 401


async def test_register_binds_row_to_the_session_and_returns_no_token(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    r = await a.post("/api/push/native-subscriptions", body())
    assert r.status_code == 201, r.text
    assert FCM_TOKEN not in r.text
    assert set(r.json()) == {"id", "created_at", "last_success_at"}
    (row,) = await rows(db_session)
    session = await db_session.scalar(select(Session).where(Session.id == row.session_id))
    assert session is not None
    assert row.user_id == await _user_id(a) == session.user_id
    assert row.platform == "android"
    assert row.token == FCM_TOKEN


async def test_register_is_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r1 = await a.post("/api/push/native-subscriptions", body())
    r2 = await a.post("/api/push/native-subscriptions", body())
    assert r1.status_code == r2.status_code == 201
    assert r1.json()["id"] == r2.json()["id"]
    assert len(await rows(db_session)) == 1


async def test_token_moves_to_the_new_user_and_session(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await a.post("/api/push/native-subscriptions", body())
    (before,) = await rows(db_session)
    before_id, before_session = before.id, before.session_id
    assert (await b.post("/api/push/native-subscriptions", body())).status_code == 201
    (after,) = await rows(db_session)
    assert after.id == before_id
    assert after.user_id == await _user_id(b)
    assert after.session_id != before_session
    # a no longer owns it: a's unregister leaves b's row intact
    assert (await unreg(a)).status_code == 204
    assert len(await rows(db_session)) == 1


async def test_unregister_removes_only_the_callers_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await a.post("/api/push/native-subscriptions", body())
    foreign = await unreg(b)
    assert foreign.status_code == 204
    assert len(await rows(db_session)) == 1
    assert (await unreg(a)).status_code == 204
    assert await rows(db_session) == []
    assert (await unreg(a)).status_code == 204  # idempotent, same response


async def test_logout_removes_the_devices_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await a.post("/api/push/native-subscriptions", body())
    await a.post("/api/push/native-subscriptions", body(APNS_TOKEN, "ios"))
    assert len(await rows(db_session)) == 2
    assert (await a.post("/api/auth/logout")).status_code == 204
    assert await rows(db_session) == []


async def test_expired_sessions_take_their_rows_with_them(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await a.post("/api/push/native-subscriptions", body())
    await db_session.execute(
        update(Session).values(expires_at=datetime.now(UTC) - timedelta(days=1))
    )
    await purge_auth(db_session, datetime.now(UTC))
    assert await rows(db_session) == []


@pytest.mark.parametrize(
    "payload",
    [
        {"platform": "windows", "token": FCM_TOKEN},
        {"platform": "android", "token": ""},
        {"platform": "android", "token": "x" * 4097},
        {"platform": "android", "token": "has space" + "a" * 20},
        {"platform": "android", "token": "line\nbreak" + "a" * 20},
        {"platform": "ios", "token": "zz" * 40},
        {"platform": "ios", "token": "ab" * 10},
    ],
)
async def test_rejects_invalid_platform_or_token(make_actor, db_session, payload) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.post("/api/push/native-subscriptions", payload)
    assert r.status_code == 422
    assert not payload["token"] or payload["token"] not in r.text
    assert await rows(db_session) == []


async def test_accepts_real_looking_tokens(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    assert (await a.post("/api/push/native-subscriptions", body())).status_code == 201
    r = await a.post("/api/push/native-subscriptions", body(APNS_TOKEN, "ios"))
    assert r.status_code == 201


async def test_unconfigured_platform_gives_503(make_actor, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    monkeypatch.setattr(
        "rumbo.notifications.router.native_configured",
        _flags(android=True),
    )
    a = await make_actor("a@example.com")
    r = await a.post("/api/push/native-subscriptions", body(APNS_TOKEN, "ios"))
    assert r.status_code == 503
    assert r.json()["code"] == "native_push_not_configured"
    assert (await a.post("/api/push/native-subscriptions", body())).status_code == 201


async def test_mutating_endpoints_require_csrf(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    for method in ("POST", "DELETE"):
        r = await a.client.request(method, "/api/push/native-subscriptions", json=body())
        assert r.status_code == 403, method


async def test_register_is_rate_limited_per_user(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    codes = [
        (await a.post("/api/push/native-subscriptions", body(f"tok{i:03d}" + "a" * 20))).status_code
        for i in range(21)
    ]
    assert codes[:20] == [201] * 20
    assert codes[20] == 429
    assert (await b.post("/api/push/native-subscriptions", body())).status_code == 201


async def test_device_cap_drops_the_oldest(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    for n in range(10):
        assert (
            await a.post("/api/push/native-subscriptions", body(f"tok{n:03d}" + "a" * 20))
        ).status_code == 201
    for n in range(10):
        await db_session.execute(
            update(NativePushSubscription)
            .where(NativePushSubscription.token == f"tok{n:03d}" + "a" * 20)
            .values(created_at=datetime(2026, 1, 1, tzinfo=UTC) + timedelta(minutes=n))
        )
    assert (await a.post("/api/push/native-subscriptions", body())).status_code == 201
    tokens = {r.token for r in await rows(db_session)}
    assert len(tokens) == 10
    assert "tok000" + "a" * 20 not in tokens
    assert FCM_TOKEN in tokens


async def test_public_key_reports_native_flags(make_actor, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.get("/api/push/public-key")
    assert r.json()["native"] == {"android": True, "ios": True}
    monkeypatch.setattr(
        "rumbo.notifications.router.native_configured",
        _flags(ios=True),
    )
    assert (await a.get("/api/push/public-key")).json()["native"] == {
        "android": False,
        "ios": True,
    }


async def test_tokens_never_appear_in_logs(make_actor, caplog) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    with caplog.at_level(logging.DEBUG):
        await a.post("/api/push/native-subscriptions", body())
        await unreg(a)
    assert FCM_TOKEN not in caplog.text
    assert "APA91b" not in caplog.text


async def test_register_and_unregister_commit(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    """get_session does not commit for the route, so the service must (the test session wraps
    everything in one rolled-back transaction, so persistence is proven by the commit call)."""
    a = await make_actor("a@example.com")
    commits = 0
    real = db_session.commit

    async def counting() -> None:
        nonlocal commits
        commits += 1
        await real()

    monkeypatch.setattr(db_session, "commit", counting)
    await a.post("/api/push/native-subscriptions", body())
    assert commits >= 1
    before = commits
    await unreg(a)
    assert commits > before


async def test_register_upserts_an_existing_row_of_another_user(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    """The token row already exists for another user: the single upsert statement moves it (no
    insert race, no IntegrityError)."""
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await a.post("/api/push/native-subscriptions", body())
    r = await b.post("/api/push/native-subscriptions", body(FCM_TOKEN, "android"))
    assert r.status_code == 201
    (row,) = await rows(db_session)
    assert row.user_id == await _user_id(b)
