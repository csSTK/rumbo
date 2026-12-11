import logging
import uuid

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.auth import hash_token
from rumbo.config import get_settings
from rumbo.trips.models import TripInviteLink
from tests.trips.test_sharing import _anon

NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def _trip(actor) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", NEW)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _count(db: AsyncSession) -> int:
    return await db.scalar(select(func.count()).select_from(TripInviteLink)) or 0


def _url(tid: str, suffix: str = "") -> str:
    return f"/api/trips/{tid}/invite-links{suffix}"


async def test_owner_creates_lists_rotates_and_revokes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    r = await a.post(_url(tid), {"role": "editor"})
    assert r.status_code == 201, r.text
    created = r.json()
    assert created["max_uses"] == 20 and created["use_count"] == 0
    assert created["url"].endswith(f"/join/{created['token']}")
    row = await db_session.scalar(select(TripInviteLink))
    assert row is not None and row.token_hash == hash_token(created["token"])

    listed = (await a.get(_url(tid))).json()
    assert len(listed) == 1 and listed[0]["id"] == created["id"] and listed[0]["members"] == []
    assert "token" not in listed[0] and "url" not in listed[0] and "token_hash" not in listed[0]
    assert created["token"] not in (await a.get(_url(tid))).text

    rot = await a.post(_url(tid, f"/{created['id']}/rotate"))
    assert rot.status_code == 200 and rot.json()["token"] != created["token"]
    await db_session.refresh(row)
    assert row.token_hash == hash_token(rot.json()["token"])

    assert (await a.delete(_url(tid, f"/{created['id']}"))).status_code == 204
    assert (await a.delete(_url(tid, f"/{created['id']}"))).status_code == 204
    assert (await a.get(_url(tid))).json() == []
    assert (await a.post(_url(tid), {"role": "editor"})).status_code == 201


async def test_second_create_conflicts_with_code(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    assert (await a.post(_url(tid), {"role": "viewer"})).status_code == 201
    r = await a.post(_url(tid), {"role": "viewer"})
    assert r.status_code == 409 and r.json()["code"] == "invite_link_exists"


async def test_invalid_bodies_are_422_and_create_no_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    for body in (
        {"role": "owner"},
        {"role": "editor", "expires_in_days": 5},
        {"role": "editor", "max_uses": 0},
        {"role": "editor", "max_uses": 101},
    ):
        assert (await a.post(_url(tid), body)).status_code == 422, body
    assert await _count(db_session) == 0


async def test_only_owners_may_manage_links(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    ed = await make_actor("ed@example.com")
    vw = await make_actor("vw@example.com")
    out = await make_actor("out@example.com")
    assert (await a.invite(tid, "ed@example.com", "editor")).status_code == 201
    assert (await a.invite(tid, "vw@example.com", "viewer")).status_code == 201
    link = (await a.post(_url(tid), {"role": "editor"})).json()
    before = await _count(db_session)
    for who, code in ((ed, 403), (vw, 403), (out, 404)):
        assert (await who.post(_url(tid), {"role": "viewer"})).status_code == code
        assert (await who.get(_url(tid))).status_code == code
        assert (await who.post(_url(tid, f"/{link['id']}/rotate"))).status_code == code
        assert (await who.delete(_url(tid, f"/{link['id']}"))).status_code == code
    anon = _anon(a)
    assert (await anon.get(_url(tid))).status_code == 401
    assert (await anon.post(_url(tid), json={"role": "editor"})).status_code == 401
    assert await _count(db_session) == before
    row = await db_session.scalar(select(TripInviteLink))
    assert row is not None and row.revoked_at is None
    assert row.token_hash == hash_token(link["token"])


async def test_missing_csrf_header_is_refused(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    r = await a.client.post(_url(tid), json={"role": "editor"})
    assert r.status_code == 403
    assert await _count(db_session) == 0


async def test_another_trips_link_is_not_found(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = await _trip(a), await _trip(a)
    link = (await a.post(_url(t2), {"role": "editor"})).json()
    assert (await a.post(_url(t1, f"/{link['id']}/rotate"))).status_code == 404
    assert (await a.delete(_url(t1, f"/{link['id']}"))).status_code == 404
    assert (await a.post(_url(t1, f"/{uuid.uuid4()}/rotate"))).status_code == 404
    assert len((await a.get(_url(t2))).json()) == 1


async def test_create_and_rotate_are_rate_limited_per_user(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    base = a.app.dependency_overrides[get_settings]()
    s = base.model_copy(update={"invite_link_rate_limit": 2})
    a.app.dependency_overrides[get_settings] = lambda: s
    link = (await a.post(_url(tid), {"role": "editor"})).json()
    assert (await a.post(_url(tid, f"/{link['id']}/rotate"))).status_code == 200
    r = await a.post(_url(tid), {"role": "viewer"})
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    assert "retry-after" in r.headers
    r = await a.post(_url(tid, f"/{link['id']}/rotate"))
    assert r.status_code == 429


async def test_no_token_in_logs(make_actor, caplog) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    with caplog.at_level(logging.DEBUG):
        created = (await a.post(_url(tid), {"role": "editor"})).json()
        await a.get(_url(tid))
        rotated = (await a.post(_url(tid, f"/{created['id']}/rotate"))).json()
    text = caplog.text + " ".join(str(r.args) for r in caplog.records)
    assert created["token"] not in text and rotated["token"] not in text
