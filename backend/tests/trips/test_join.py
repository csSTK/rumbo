"""Public join endpoints of group invite links: preview, join, locks, limits and notifications."""

import asyncio
import logging
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.common.ratelimit import RateLimiter
from rumbo.jobs.push_delivery import deliver_pushes
from rumbo.notifications.models import Notification, PushMute, PushSubscription
from rumbo.trips import invite_links
from rumbo.trips.models import Trip, TripInvite, TripInviteLink, TripMember
from tests.helpers.push import FakePushSender, login_session_id
from tests.helpers.sync import seed
from tests.trips.test_sharing import _anon

PREVIEW_KEYS = {"trip_title", "owner_name", "role", "start_date", "end_date", "already_member"}
INVALID = {"code": "invite_link_invalid", "message": "This invite link is no longer valid"}


async def _trip(actor, **extra: Any) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", {"title": "Portugal", "travel_style": "road_trip", **extra})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _link(actor, tid: str, role: str = "editor", **body: Any) -> dict[str, Any]:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{tid}/invite-links", {"role": role, **body})
    assert r.status_code == 201, r.text
    return r.json()  # type: ignore[no-any-return]


async def _role(db: AsyncSession, tid: str, email: str) -> str | None:
    return await db.scalar(
        select(TripMember.role)
        .join(User, User.id == TripMember.user_id)
        .where(TripMember.trip_id == uuid.UUID(tid), User.email == email)
    )


async def _members(db: AsyncSession, tid: str) -> int:
    return (
        await db.scalar(
            select(func.count()).select_from(TripMember).where(TripMember.trip_id == uuid.UUID(tid))
        )
        or 0
    )


async def test_preview_has_exactly_the_public_keys_and_no_private_data(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    await owner.client.patch("/api/me", json={"display_name": "Mia"}, headers=owner._headers())
    s = await seed(owner)
    tid = s["trip"]
    await db_session.execute(
        update(Trip)
        .where(Trip.id == uuid.UUID(tid))
        .values(start_date=datetime(2027, 5, 1).date(), end_date=datetime(2027, 5, 9).date())
    )
    await owner.post(
        f"/api/trips/{tid}/members", {"email": "pending-invitee@example.com", "role": "viewer"}
    )
    link = await _link(owner, tid)
    r = await _anon(owner).get(f"/api/join/{link['token']}")
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == PREVIEW_KEYS
    assert body == {
        "trip_title": "Portugal",
        "owner_name": "Mia",
        "role": "editor",
        "start_date": "2027-05-01",
        "end_date": "2027-05-09",
        "already_member": None,
    }
    for secret in ("owner@example.com", "pending-invitee", "Cabo da Roca", link["token"]):
        assert secret not in r.text
    assert r.headers["cache-control"] == "no-store"


async def test_owner_name_is_null_without_display_name(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    link = await _link(owner, await _trip(owner), "viewer")
    body = (await _anon(owner).get(f"/api/join/{link['token']}")).json()
    assert body["owner_name"] is None and body["role"] == "viewer"
    assert "owner" not in str(body["owner_name"])


async def test_preview_reports_membership_only_with_a_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    other = await make_actor("other@example.com")
    link = await _link(owner, await _trip(owner))
    assert (await owner.get(f"/api/join/{link['token']}")).json()["already_member"] is True
    assert (await other.get(f"/api/join/{link['token']}")).json()["already_member"] is False


async def _dead_tokens(owner, make_actor, db_session) -> dict[str, str]:  # type: ignore[no-untyped-def]
    """One token per dead case."""
    tokens = {"unknown": "u" * 43}

    tid = await _trip(owner)
    tokens["expired"] = (await _link(owner, tid))["token"]
    await db_session.execute(
        update(TripInviteLink)
        .where(TripInviteLink.trip_id == uuid.UUID(tid))
        .values(expires_at=datetime.now(UTC) - timedelta(minutes=1))
    )

    tid = await _trip(owner)
    link = await _link(owner, tid)
    tokens["revoked"] = link["token"]
    assert (await owner.delete(f"/api/trips/{tid}/invite-links/{link['id']}")).status_code == 204

    tid = await _trip(owner)
    link = await _link(owner, tid)
    tokens["rotated"] = link["token"]
    assert (
        await owner.post(f"/api/trips/{tid}/invite-links/{link['id']}/rotate")
    ).status_code == 200

    tid = await _trip(owner)
    link = await _link(owner, tid, max_uses=1)
    tokens["used_up"] = link["token"]
    first = await make_actor("first-joiner@example.com")
    assert (await first.post(f"/api/join/{link['token']}")).status_code == 201

    tid = await _trip(owner)
    tokens["deleted_trip"] = (await _link(owner, tid))["token"]
    assert (await owner.delete(f"/api/trips/{tid}")).status_code in (200, 204)
    return tokens


async def test_every_dead_token_gives_the_same_404_on_get_and_post(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    tokens = await _dead_tokens(owner, make_actor, db_session)
    joiner = await make_actor("joiner@example.com")
    seen: set[tuple[int, bytes, str]] = set()
    for name, token in tokens.items():
        for method in ("get", "post"):
            r = await getattr(joiner, method)(f"/api/join/{token}")
            assert r.status_code == 404 and r.json() == INVALID, (name, method, r.text)
            seen.add((r.status_code, r.content, r.headers["cache-control"]))
        assert (await _anon(owner).get(f"/api/join/{token}")).content == r.content
    assert len(seen) == 1
    assert await _role(db_session, str(uuid.uuid4()), "joiner@example.com") is None
    assert (
        await db_session.scalar(
            select(func.count())
            .select_from(TripMember)
            .join(User, User.id == TripMember.user_id)
            .where(User.email == "joiner@example.com")
        )
        == 0
    )


async def test_get_never_joins_and_post_needs_csrf_and_a_session(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    joiner = await make_actor("joiner@example.com")
    tid = await _trip(owner)
    token = (await _link(owner, tid))["token"]
    assert (await joiner.get(f"/api/join/{token}")).status_code == 200
    assert await _role(db_session, tid, "joiner@example.com") is None

    assert (await _anon(owner).post(f"/api/join/{token}")).status_code == 401
    no_csrf = await joiner.client.post(f"/api/join/{token}")
    assert no_csrf.status_code == 403
    assert await _role(db_session, tid, "joiner@example.com") is None
    assert (await db_session.scalar(select(TripInviteLink.use_count))) == 0


async def test_join_creates_the_membership_with_the_link_role_and_counts_the_use(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    joiner = await make_actor("joiner@example.com")
    tid = await _trip(owner)
    link = await _link(owner, tid, "viewer")
    r = await joiner.post(f"/api/join/{link['token']}")
    assert r.status_code == 201 and r.json() == {"trip_id": tid, "joined": True}
    assert await _role(db_session, tid, "joiner@example.com") == "viewer"
    row = await db_session.scalar(select(TripInviteLink))
    assert row is not None and row.use_count == 1
    via = await db_session.scalar(
        select(TripMember.joined_via_link_id)
        .join(User, User.id == TripMember.user_id)
        .where(User.email == "joiner@example.com")
    )
    assert via == row.id
    listed = (await owner.get(f"/api/trips/{tid}/invite-links")).json()
    assert [m["email"] for m in listed[0]["members"]] == ["joiner@example.com"]
    # a second join of the same user keeps one membership and consumes nothing
    again = await joiner.post(f"/api/join/{link['token']}")
    assert again.status_code == 200 and again.json() == {"trip_id": tid, "joined": False}
    assert await _members(db_session, tid) == 2
    await db_session.refresh(row)
    assert row.use_count == 1


async def test_existing_editor_joining_through_a_viewer_link_keeps_the_role(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    editor = await make_actor("editor@example.com")
    tid = await _trip(owner)
    await owner.invite(tid, "editor@example.com", "editor")
    token = (await _link(owner, tid, "viewer"))["token"]
    r = await editor.post(f"/api/join/{token}")
    assert r.status_code == 200 and r.json() == {"trip_id": tid, "joined": False}
    assert await _role(db_session, tid, "editor@example.com") == "editor"
    assert (await db_session.scalar(select(TripInviteLink.use_count))) == 0


async def test_join_accepts_a_pending_email_invite_of_the_joiner(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    joiner = await make_actor("joiner@example.com")
    tid = await _trip(owner)
    r = await owner.post(
        f"/api/trips/{tid}/members", {"email": "Joiner@example.com", "role": "viewer"}
    )
    assert r.status_code == 201
    token = (await _link(owner, tid, "editor"))["token"]
    assert (await joiner.post(f"/api/join/{token}")).status_code == 201
    invite = await db_session.scalar(select(TripInvite).where(TripInvite.trip_id == uuid.UUID(tid)))
    assert invite is not None and invite.status == "accepted" and invite.resolved_at is not None
    assert await _role(db_session, tid, "joiner@example.com") == "editor"


async def test_each_owner_gets_one_member_joined_notification_without_the_token(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    await make_actor("co@example.com")
    joiner = await make_actor("mia@example.com")
    tid = await _trip(owner)
    await owner.invite(tid, "co@example.com", "owner")
    await owner.invite(tid, "viewer@example.com", "viewer")
    link = await _link(owner, tid)
    assert (await joiner.post(f"/api/join/{link['token']}")).status_code == 201
    rows = list(
        (
            await db_session.scalars(
                select(Notification).where(Notification.kind == "member_joined")
            )
        ).all()
    )
    users = {u.id: u.email for u in (await db_session.scalars(select(User))).all()}
    assert sorted(users[n.user_id] for n in rows) == ["co@example.com", "owner@example.com"]
    for n in rows:
        assert n.payload == {"name": "mia", "trip": "Portugal", "url": f"/trips/{tid}/members"}
        assert link["token"] not in str(n.payload)
    # a repeated join creates no second notification
    await joiner.post(f"/api/join/{link['token']}")
    assert (
        len(
            list(
                (
                    await db_session.scalars(
                        select(Notification).where(Notification.kind == "member_joined")
                    )
                ).all()
            )
        )
        == 2
    )


async def test_member_cap_is_full_for_the_51st_member(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    joiner = await make_actor("late@example.com")
    tid = await _trip(owner)
    token = (await _link(owner, tid))["token"]
    users = [User(email=f"filler{i}@example.com") for i in range(49)]
    db_session.add_all(users)
    await db_session.flush()
    db_session.add_all(
        TripMember(trip_id=uuid.UUID(tid), user_id=u.id, role="viewer") for u in users
    )
    await db_session.flush()
    assert await _members(db_session, tid) == 50
    r = await joiner.post(f"/api/join/{token}")
    assert r.status_code == 409 and r.json()["code"] == "trip_full"
    assert await _members(db_session, tid) == 50
    assert (await db_session.scalar(select(TripInviteLink.use_count))) == 0


async def test_per_ip_limit_returns_429_with_retry_after_and_counts_dead_tokens(  # type: ignore[no-untyped-def]
    make_actor,
) -> None:
    owner = await make_actor("owner@example.com")
    owner.app.state.join_ip_limiter = RateLimiter(3, 60.0)
    anon = _anon(owner)
    for i in range(3):
        assert (await anon.get(f"/api/join/dead-{i}")).status_code == 404
    r = await anon.get("/api/join/dead-4")
    assert r.status_code == 429 and int(r.headers["retry-after"]) > 0
    assert (await anon.post("/api/join/dead-5")).status_code == 429


async def test_per_token_limit_returns_429_after_the_limit(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    owner.app.state.join_token_limiter = RateLimiter(2, 3600.0)
    token = (await _link(owner, await _trip(owner)))["token"]
    assert (await owner.get(f"/api/join/{token}")).status_code == 200
    assert (await owner.post(f"/api/join/{token}")).status_code == 200
    r = await owner.get(f"/api/join/{token}")
    assert r.status_code == 429 and "retry-after" in r.headers
    # another token is not affected
    assert (await owner.get("/api/join/other-token")).status_code == 404


async def test_the_token_is_never_logged(make_actor, caplog: pytest.LogCaptureFixture) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    joiner = await make_actor("joiner@example.com")
    link = await _link(owner, await _trip(owner))
    dead = "dead-token-" + "z" * 30
    caplog.set_level(logging.DEBUG)
    await _anon(owner).get(f"/api/join/{link['token']}")
    await joiner.get(f"/api/join/{dead}")
    await joiner.post(f"/api/join/{dead}")
    assert (await joiner.post(f"/api/join/{link['token']}")).status_code == 201
    await joiner.post(f"/api/join/{link['token']}")
    text = caplog.text + " ".join(str(r.args) for r in caplog.records)
    assert link["token"] not in text and dead not in text


# Committed data below: separate sessions, like parallel requests.


@pytest.fixture
async def committed(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID, uuid.UUID, str]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    owner, trip_id = uuid.uuid4(), uuid.uuid4()
    token = "tok-" + uuid.uuid4().hex
    tag = uuid.uuid4().hex[:8]
    async with maker() as s:
        s.add(User(id=owner, email=f"join-{tag}-owner@example.com", locale="de"))
        await s.flush()
        s.add(Trip(id=trip_id, title="Lissabon", travel_style="road_trip"))
        await s.flush()
        s.add(TripMember(trip_id=trip_id, user_id=owner, role="owner"))
        await s.commit()
    try:
        yield maker, trip_id, owner, token
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.email.like(f"join-{tag}-%")))
            await s.commit()
        await engine.dispose()


async def _add_link(maker, trip_id, owner, token, max_uses: int = 20) -> uuid.UUID:  # type: ignore[no-untyped-def]
    from rumbo.common.auth import hash_token

    async with maker() as s:
        link = TripInviteLink(
            trip_id=trip_id,
            role="editor",
            token_hash=hash_token(token),
            created_by_user_id=owner,
            expires_at=datetime.now(UTC) + timedelta(days=7),
            max_uses=max_uses,
        )
        s.add(link)
        await s.commit()
        return link.id


async def _new_users(maker, owner_email: str, n: int) -> list[User]:  # type: ignore[no-untyped-def]
    prefix = owner_email.removesuffix("-owner@example.com")
    async with maker() as s:
        users = [User(email=f"{prefix}-u{i}@example.com") for i in range(n)]
        s.add_all(users)
        await s.commit()
        return users


async def _join(maker, user: User, token: str) -> str:  # type: ignore[no-untyped-def]
    async with maker() as s:
        try:
            result = await invite_links.join_link(s, user, token)
        except HTTPException as e:
            return str(getattr(e, "code", e.detail))
        return "joined" if result.joined else "member"


async def test_concurrent_joins_never_pass_max_uses(committed: Any) -> None:
    maker, trip_id, owner, token = committed
    link_id = await _add_link(maker, trip_id, owner, token, max_uses=3)
    async with maker() as s:
        owner_email = (await s.get_one(User, owner)).email
    users = await _new_users(maker, owner_email, 8)
    results = await asyncio.gather(*(_join(maker, u, token) for u in users))
    assert results.count("joined") == 3
    assert results.count("invite_link_invalid") == 5
    async with maker() as s:
        assert (await s.get_one(TripInviteLink, link_id)).use_count == 3
        count = await s.scalar(
            select(func.count()).select_from(TripMember).where(TripMember.trip_id == trip_id)
        )
    assert count == 4  # owner + 3


async def test_concurrent_joins_at_49_members_end_at_50(committed: Any) -> None:
    maker, trip_id, owner, token = committed
    await _add_link(maker, trip_id, owner, token)
    async with maker() as s:
        owner_email = (await s.get_one(User, owner)).email
    users = await _new_users(maker, owner_email, 52)
    async with maker() as s:
        s.add_all(TripMember(trip_id=trip_id, user_id=u.id, role="viewer") for u in users[:48])
        await s.commit()
    results = await asyncio.gather(*(_join(maker, u, token) for u in users[48:]))
    assert results.count("joined") == 1
    assert results.count("trip_full") == 3
    async with maker() as s:
        count = await s.scalar(
            select(func.count()).select_from(TripMember).where(TripMember.trip_id == trip_id)
        )
    assert count == 50


async def test_join_pushes_in_the_owners_language_and_the_group_mute_stops_only_the_push(  # type: ignore[no-untyped-def]
    committed: Any,
) -> None:
    maker, trip_id, owner, token = committed
    await _add_link(maker, trip_id, owner, token)
    async with maker() as s:
        owner_email = (await s.get_one(User, owner)).email
        s.add(
            PushSubscription(
                user_id=owner,
                session_id=await login_session_id(s, owner),
                endpoint="https://fcm.googleapis.com/fcm/send/j1",
                p256dh="p",
                auth="a",
            )
        )
        await s.commit()
    users = await _new_users(maker, owner_email, 2)
    assert await _join(maker, users[0], token) == "joined"
    sender = FakePushSender()
    now = datetime.now(UTC)
    assert await deliver_pushes(maker, now, sender) == 1
    _, payload = sender.sent[0]
    assert payload["body"].endswith("Lissabon per Link beigetreten.")
    assert payload["url"] == f"/trips/{trip_id}/members"
    async with maker() as s:
        s.add(PushMute(user_id=owner, kind_group="trip_invite"))
        await s.commit()
    assert await _join(maker, users[1], token) == "joined"
    await deliver_pushes(maker, now, sender)
    assert len(sender.sent) == 1  # muted: no second push
    async with maker() as s:
        kinds = list(
            (await s.scalars(select(Notification.kind).where(Notification.user_id == owner))).all()
        )
    assert kinds == ["member_joined", "member_joined"]  # still in the in-app list


async def test_lost_race_with_an_accepted_invite_consumes_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    owner = await make_actor("owner@example.com")
    joiner = await make_actor("joiner@example.com")
    tid = await _trip(owner)
    await owner.invite(tid, "joiner@example.com", "viewer")
    token = (await _link(owner, tid, "editor"))["token"]

    async def not_yet_a_member(*_a: Any) -> bool:
        return False  # the invite was accepted right after this check

    monkeypatch.setattr(invite_links, "is_member", not_yet_a_member)
    r = await joiner.post(f"/api/join/{token}")
    assert r.status_code == 200 and r.json() == {"trip_id": tid, "joined": False}
    assert await _role(db_session, tid, "joiner@example.com") == "viewer"
    assert (await db_session.scalar(select(TripInviteLink.use_count))) == 0
    kinds = list((await db_session.scalars(select(Notification.kind))).all())
    assert "member_joined" not in kinds
