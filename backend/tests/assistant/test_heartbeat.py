"""SSE heartbeats while a chat turn is silent, and a dropped client ends the turn cleanly."""

import asyncio
from typing import Any

from sqlalchemy import func, select

from rumbo.assistant import chat, service
from rumbo.assistant.models import ChatMessage, ChatSession
from tests.assistant.conftest import reply, tool
from tests.helpers.assistant import send_message, setup_chat


def _gate(llm: Any) -> tuple[asyncio.Event, asyncio.Event]:
    entered, release = asyncio.Event(), asyncio.Event()
    original = llm._stream

    async def gated(request):  # type: ignore[no-untyped-def]
        entered.set()
        await release.wait()
        async for item in original(request):
            yield item

    llm._stream = gated
    return entered, release


async def _lease(db: Any, sid: str) -> Any:
    db.expire_all()
    return await db.scalar(select(ChatSession.turn_token).where(ChatSession.id == sid))


async def test_with_heartbeat_pings_while_the_stream_is_silent_and_keeps_order() -> None:
    async def source():  # type: ignore[no-untyped-def]
        yield "a"
        await asyncio.sleep(0.12)
        yield "b"

    out = [c async for c in chat.with_heartbeat(source(), 0.03)]
    assert out[0] == "a" and out[-1] == "b"
    assert out.count(": ping\n\n") >= 2
    assert [c for c in out if c != ": ping\n\n"] == ["a", "b"]


async def test_with_heartbeat_closes_the_source_when_the_consumer_stops() -> None:
    closed = asyncio.Event()

    async def source():  # type: ignore[no-untyped-def]
        try:
            yield "a"
            await asyncio.sleep(60)
        finally:
            closed.set()

    gen = chat.with_heartbeat(source(), 0.03)
    assert await gen.__anext__() == "a"
    await gen.aclose()
    assert closed.is_set()


async def test_stalled_model_gets_ping_comments_in_the_response(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, monkeypatch
) -> None:
    monkeypatch.setattr(chat, "HEARTBEAT_SECONDS", 0.05)
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("hello")]
    entered, release = _gate(llm)
    task = asyncio.create_task(send_message(a, sid, "one"))
    await asyncio.wait_for(entered.wait(), 5)
    await asyncio.sleep(0.3)
    release.set()
    response = await task
    assert response.status_code == 200
    assert response.text.count(": ping\n\n") >= 2
    assert "event: done" in response.text
    assert response.text.index(": ping") < response.text.index("event: text")


async def _drop_client(actor: Any, sid: str, entered: asyncio.Event) -> list[dict]:
    """Run the send endpoint through the raw ASGI app; once the model has started, the client
    sends `http.disconnect` (the real path: Starlette cancels the response's task group)."""
    import json

    body = json.dumps({"text": "one"}).encode()
    cookies = "; ".join(f"{c.name}={c.value}" for c in actor.client.cookies.jar)
    headers = {"content-type": "application/json", "host": "test", "cookie": cookies}
    headers.update(actor._headers())
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": f"/api/chat-sessions/{sid}/messages",
        "raw_path": f"/api/chat-sessions/{sid}/messages".encode(),
        "query_string": b"",
        "root_path": "",
        "headers": [(k.encode(), v.encode()) for k, v in headers.items()],
        "client": ("127.0.0.1", 1234),
        "server": ("test", 80),
        "state": {},
    }
    sent_body = False
    sent: list[dict] = []

    async def receive() -> dict:
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        await entered.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict) -> None:
        sent.append(message)

    await asyncio.wait_for(actor.app(scope, receive, send), 10)
    return sent


async def test_real_asgi_disconnect_releases_lease_and_usage(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, monkeypatch
) -> None:
    from rumbo.ai_settings.models import AiUsage

    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("never"), reply("after")]
    entered, release = _gate(llm)
    slow = service._release

    async def slow_release(db, session_id, token):  # type: ignore[no-untyped-def]
        await asyncio.sleep(0.05)  # a real database round trip: the scope's cancel hits again
        await slow(db, session_id, token)

    monkeypatch.setattr(service, "_release", slow_release)
    await _drop_client(a, sid, entered)
    assert await _lease(db_session, sid) is None
    db_session.expire_all()
    pending = await db_session.scalar(select(func.count()).select_from(AiUsage))
    assert pending == 0  # no provider call completed: the reservation is released
    release.set()
    assert (await send_message(a, sid, "two")).status_code == 200


async def test_history_stays_replayable_after_a_disconnect_mid_tools(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [
        reply(tool("get_trip")),
        reply("never"),
        reply("after"),
    ]
    original = llm._stream
    calls = 0
    entered, release = asyncio.Event(), asyncio.Event()

    async def second_call_stalls(request):  # type: ignore[no-untyped-def]
        nonlocal calls
        calls += 1
        if calls == 2:
            entered.set()
            await release.wait()
        async for item in original(request):
            yield item

    llm._stream = second_call_stalls
    await _drop_client(a, sid, entered)
    rows = list(
        await db_session.scalars(
            select(ChatMessage).where(ChatMessage.session_id == sid).order_by(ChatMessage.position)
        )
    )
    uses = {b["id"] for m in rows for b in m.content if b.get("type") == "tool_use"}
    results = {b["tool_use_id"] for m in rows for b in m.content if b.get("type") == "tool_result"}
    assert uses == results
    release.set()
    assert (await send_message(a, sid, "two")).status_code == 200
