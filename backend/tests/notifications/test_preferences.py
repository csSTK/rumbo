import uuid

from sqlalchemy import select

from rumbo.notifications.models import NOTIFICATION_KINDS, PUSH_KIND_GROUPS, PushMute

GROUPS = [
    "train_status",
    "booking_import",
    "settle_up",
    "document_expiry",
    "poll_closed",
    "trip_invite",
    "reminders",
]


async def put(actor, body):  # type: ignore[no-untyped-def]
    return await actor.client.put(
        "/api/notifications/preferences", json=body, headers=actor._headers()
    )


def enabled(resp) -> dict[str, bool]:  # type: ignore[no-untyped-def]
    return {i["group"]: i["enabled"] for i in resp.json()["items"]}


def test_groups_cover_every_kind_exactly_once() -> None:
    assert list(PUSH_KIND_GROUPS) == GROUPS
    kinds = [k for ks in PUSH_KIND_GROUPS.values() for k in ks]
    assert sorted(kinds) == sorted(NOTIFICATION_KINDS)


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.get("/api/notifications/preferences")).status_code == 401
    assert (
        await client.put("/api/notifications/preferences", json={"items": []})
    ).status_code == 401


async def test_defaults_to_all_enabled(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.get("/api/notifications/preferences")
    assert r.status_code == 200
    assert [i["group"] for i in r.json()["items"]] == GROUPS
    assert all(enabled(r).values())


async def test_put_mutes_and_unmutes_only_given_groups(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await put(a, {"items": [{"group": "settle_up", "enabled": False}]})
    assert r.status_code == 200, r.text
    assert enabled(r)["settle_up"] is False
    assert sum(not v for v in enabled(r).values()) == 1
    r = await put(
        a,
        {
            "items": [
                {"group": "poll_closed", "enabled": False},
                {"group": "settle_up", "enabled": True},
            ]
        },
    )
    assert enabled(r)["settle_up"] is True and enabled(r)["poll_closed"] is False
    assert enabled(await a.get("/api/notifications/preferences")) == enabled(r)


async def test_put_is_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = {"items": [{"group": "settle_up", "enabled": False}]}
    assert (await put(a, body)).status_code == 200
    assert (await put(a, body)).status_code == 200
    assert len((await db_session.scalars(select(PushMute))).all()) == 1


async def test_preferences_are_per_user(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await put(a, {"items": [{"group": "trip_invite", "enabled": False}]})
    assert all(enabled(await b.get("/api/notifications/preferences")).values())
    assert enabled(await a.get("/api/notifications/preferences"))["trip_invite"] is False


async def test_rejects_unknown_group(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await put(a, {"items": [{"group": "nonsense", "enabled": False}]})
    assert r.status_code == 422
    assert all(enabled(await a.get("/api/notifications/preferences")).values())


async def test_put_requires_csrf(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.client.put("/api/notifications/preferences", json={"items": []})
    assert r.status_code == 403


async def test_mutes_cascade_with_user(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.auth.models import User

    a = await make_actor("a@example.com")
    await put(a, {"items": [{"group": "settle_up", "enabled": False}]})
    uid = uuid.UUID((await a.get("/api/auth/me")).json()["id"])
    await db_session.delete(await db_session.get_one(User, uid))
    await db_session.flush()
    assert (await db_session.scalars(select(PushMute))).all() == []


def test_poll_started_belongs_to_the_polls_push_group() -> None:
    from rumbo.notifications.models import PUSH_KIND_GROUPS

    assert PUSH_KIND_GROUPS["poll_closed"] == ("poll_closed", "poll_started")
