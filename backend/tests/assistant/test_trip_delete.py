import uuid

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import service
from rumbo.assistant.models import ChatMessage, ChatSession

NEW = {"title": "Portugal", "travel_style": "road_trip"}
TEXT = [{"type": "text", "text": "Add a beach day"}]


async def _trip(actor) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", NEW)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _chat(actor, db: AsyncSession, tid: str) -> uuid.UUID:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{tid}/chat-sessions", {})
    assert r.status_code == 201, r.text
    sess = await db.get(ChatSession, uuid.UUID(r.json()["id"]))
    assert sess is not None
    await service.append_message(db, sess, "user", TEXT)
    await service.append_message(db, sess, "assistant", TEXT)
    return sess.id


async def test_soft_deleting_a_trip_deletes_its_chats_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    doomed = await _trip(a)
    kept = await _trip(a)
    doomed_sess = await _chat(a, db_session, doomed)
    kept_sess = await _chat(a, db_session, kept)
    # a second member's chat in the deleted trip goes too
    await a.invite(doomed, "b@example.com", "editor")
    b_resp = await b.post(f"/api/trips/{doomed}/chat-sessions", {})
    assert b_resp.status_code == 201, b_resp.text

    assert (await a.delete(f"/api/trips/{doomed}")).status_code == 204

    db_session.expire_all()
    remaining = set((await db_session.scalars(select(ChatSession.trip_id))).all())
    assert remaining == {uuid.UUID(kept)}
    assert await db_session.get(ChatSession, doomed_sess) is None
    assert await db_session.get(ChatSession, kept_sess) is not None
    messages = (await db_session.scalars(select(ChatMessage.session_id).distinct())).all()
    assert set(messages) == {kept_sess}
    # the trip stays soft-deleted: access is still blocked
    assert (await a.get(f"/api/trips/{doomed}/chat-sessions")).status_code == 404
    assert (await a.get(f"/api/trips/{kept}/chat-sessions")).status_code == 200
    assert await db_session.scalar(text("SELECT count(*) FROM chat_messages")) == 2
