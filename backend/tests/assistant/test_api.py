import uuid

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import service
from rumbo.assistant.models import ChatMessage, ChatSession
from rumbo.auth.models import User

NEW = {"title": "Portugal", "travel_style": "road_trip"}
TEXT = [{"type": "text", "text": "Add a beach day"}]


async def _trip(actor) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", NEW)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _invite(owner, trip_id: str, email: str, role: str) -> None:  # type: ignore[no-untyped-def]
    r = await owner.invite(trip_id, email, role)
    assert r.status_code in (200, 201), r.text


async def _uid(db: AsyncSession, email: str) -> uuid.UUID:
    return (await db.execute(select(User.id).where(User.email == email))).scalar_one()


async def _create(actor, tid: str, **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{tid}/chat-sessions", body)
    assert r.status_code == 201, r.text
    return r.json()


async def test_requires_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    a.client.cookies.clear()
    assert (await a.get(f"/api/trips/{tid}/chat-sessions")).status_code == 401


async def test_create_list_newest_first_and_no_ai_key_needed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    s1 = await _create(a, tid, title="First")
    s2 = await _create(a, tid)
    assert s1["title"] == "First" and s2["title"] is None
    assert s1["trip_id"] == tid
    # Both rows got the test transaction's frozen now(): a tie that only the random id would
    # break. Give them distinct past times so the order below can't depend on the clock.
    for sid, hours in ((s1["id"], 2), (s2["id"], 1)):
        await db_session.execute(
            text(
                "UPDATE chat_sessions SET last_message_at = now() - make_interval(hours => :h) "
                "WHERE id = :id"
            ),
            {"h": hours, "id": uuid.UUID(sid)},
        )
    db_session.expire_all()
    # appending to the older session makes it the newest
    sess = await db_session.get(ChatSession, uuid.UUID(s1["id"]))
    assert sess is not None
    await service.append_message(db_session, sess, "user", TEXT)
    listed = (await a.get(f"/api/trips/{tid}/chat-sessions")).json()
    assert [s["id"] for s in listed] == [s1["id"], s2["id"]]


async def test_sessions_are_private_even_within_the_same_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    tid = await _trip(a)
    await _invite(a, tid, "ed@example.com", "editor")
    s = await _create(a, tid)
    assert (await ed.get(f"/api/trips/{tid}/chat-sessions")).json() == []
    assert (await ed.get(f"/api/chat-sessions/{s['id']}/messages")).status_code == 404
    assert (await ed.delete(f"/api/chat-sessions/{s['id']}")).status_code == 404
    # still there for the owner
    assert (await a.get(f"/api/chat-sessions/{s['id']}/messages")).status_code == 200


async def test_non_members_and_unknown_ids_get_404(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    s = await _create(a, tid)
    assert (await b.get(f"/api/trips/{tid}/chat-sessions")).status_code == 404
    assert (await b.post(f"/api/trips/{tid}/chat-sessions", {})).status_code == 404
    assert (await b.get(f"/api/chat-sessions/{s['id']}/messages")).status_code == 404
    unknown = uuid.uuid4()
    assert (await a.get(f"/api/chat-sessions/{unknown}/messages")).status_code == 404
    assert (await a.delete(f"/api/chat-sessions/{unknown}")).status_code == 404


async def test_viewer_can_create_and_use_own_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    vw = await make_actor("vw@example.com")
    tid = await _trip(a)
    await _invite(a, tid, "vw@example.com", "viewer")
    s = await _create(vw, tid)
    assert (await vw.get(f"/api/trips/{tid}/chat-sessions")).json()[0]["id"] == s["id"]


async def test_removed_member_loses_access_to_own_session(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    tid = await _trip(a)
    await _invite(a, tid, "ed@example.com", "editor")
    s = await _create(ed, tid)
    uid = await _uid(db_session, "ed@example.com")
    assert (await a.delete(f"/api/trips/{tid}/members/{uid}")).status_code == 204
    assert (await ed.get(f"/api/chat-sessions/{s['id']}/messages")).status_code == 404


async def test_create_validates_title(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    for body in ({"title": ""}, {"title": "x" * 201}):
        assert (await a.post(f"/api/trips/{tid}/chat-sessions", body)).status_code == 422


async def test_delete_removes_session_and_messages(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    s = await _create(a, tid)
    sess = await db_session.get(ChatSession, uuid.UUID(s["id"]))
    assert sess is not None
    await service.append_message(db_session, sess, "user", TEXT)
    assert (await a.delete(f"/api/chat-sessions/{s['id']}")).status_code == 204
    db_session.expire_all()
    assert await db_session.scalar(select(text("count(*)")).select_from(ChatMessage)) == 0
    assert await db_session.get(ChatSession, uuid.UUID(s["id"])) is None


async def test_messages_returned_in_order_with_blocks_and_proposal(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    s = await _create(a, tid)
    sess = await db_session.get(ChatSession, uuid.UUID(s["id"]))
    assert sess is not None
    await service.append_message(db_session, sess, "user", TEXT)
    blocks = [{"type": "opaque", "provider": "anthropic", "data": {"type": "thinking"}}, *TEXT]
    prop = {"changes": [{"op": "add_stop"}]}
    await service.append_message(db_session, sess, "assistant", blocks, proposal=prop)
    msgs = (await a.get(f"/api/chat-sessions/{s['id']}/messages")).json()
    assert [m["role"] for m in msgs] == ["user", "assistant"]
    assert msgs[1]["content"] == blocks
    assert msgs[1]["proposal"] == prop and msgs[1]["proposal_status"] == "pending"
    assert msgs[0]["proposal"] is None and msgs[0]["proposal_status"] is None


async def test_deleting_the_trip_row_cascades_to_sessions(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    s = await _create(a, tid)
    await db_session.execute(text("DELETE FROM trips WHERE id = :i"), {"i": tid})
    db_session.expire_all()
    assert await db_session.get(ChatSession, uuid.UUID(s["id"])) is None


async def test_soft_deleted_trip_hides_sessions_and_hard_delete_cascades(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    s = await _create(a, tid)
    sess = await db_session.get(ChatSession, uuid.UUID(s["id"]))
    assert sess is not None
    await service.append_message(db_session, sess, "user", TEXT)
    assert (await a.delete(f"/api/trips/{tid}")).status_code == 204
    assert (await a.get(f"/api/trips/{tid}/chat-sessions")).status_code == 404
    assert (await a.post(f"/api/trips/{tid}/chat-sessions", {})).status_code == 404
    assert (await a.get(f"/api/chat-sessions/{s['id']}/messages")).status_code == 404
    # the purge (hard delete of the trip row) takes sessions and messages along
    await db_session.execute(text("DELETE FROM trips WHERE id = :i"), {"i": tid})
    db_session.expire_all()
    assert await db_session.scalar(text("SELECT count(*) FROM chat_messages")) == 0
    assert await db_session.get(ChatSession, uuid.UUID(s["id"])) is None
