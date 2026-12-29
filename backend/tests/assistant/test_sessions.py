"""Several chats per trip: titles from the first message, renaming, isolation between chats."""

import uuid

import pytest
from sqlalchemy import text

from rumbo.assistant import service
from rumbo.assistant.models import ChatSession
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply


async def _sessions(actor, tid) -> dict[str, dict]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{tid}/chat-sessions")
    assert r.status_code == 200, r.text
    return {s["id"]: s for s in r.json()}


async def _new_chat(actor, tid, **body) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{tid}/chat-sessions", body)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _rename(actor, sid, title):  # type: ignore[no-untyped-def]
    return await actor.patch(f"/api/chat-sessions/{sid}", {"title": title})


# --- titles from the first message --------------------------------------------------------


async def test_first_message_titles_the_chat_once_without_another_llm_call(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("ok"), reply("ok")]
    assert (await send_message(a, sid, "  Pack\n\n for   the\tcoast ")).status_code == 200
    assert (await _sessions(a, tid))[sid]["title"] == "Pack for the coast"
    assert len(llm.requests) == 1
    assert (await send_message(a, sid, "And food?")).status_code == 200
    assert (await _sessions(a, tid))[sid]["title"] == "Pack for the coast"
    assert len(llm.requests) == 2


@pytest.mark.parametrize(
    ("message", "title"),
    [
        ("x" * 60, "x" * 60),
        ("x" * 75, "x" * 60),
        # a word ending exactly at the limit is kept
        ("a" * 54 + " bcdef ghij", "a" * 54 + " bcdef"),
        # a word crossing the limit is dropped
        ("a" * 54 + " bcdefg hij", "a" * 54),
    ],
)
async def test_long_first_message_is_cut_at_a_word_within_60_characters(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, message, title
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("ok")]
    assert (await send_message(a, sid, message)).status_code == 200
    assert (await _sessions(a, tid))[sid]["title"] == title


async def test_a_given_or_renamed_title_is_never_overwritten(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    named = await _new_chat(a, tid, title="Food")
    assert (await _rename(a, sid, "Packing")).status_code == 200
    llm.script = [reply("ok"), reply("ok")]
    assert (await send_message(a, sid, "Plan the route")).status_code == 200
    assert (await send_message(a, named, "Plan the route")).status_code == 200
    listed = await _sessions(a, tid)
    assert listed[sid]["title"] == "Packing"
    assert listed[named]["title"] == "Food"


async def test_a_rename_during_the_first_turn_wins_over_the_stale_session(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    stale = await db_session.get(ChatSession, uuid.UUID(sid))
    assert stale is not None and stale.title is None
    # renamed behind the loaded object's back, as another request would
    await db_session.execute(
        text("UPDATE chat_sessions SET title = 'Packing' WHERE id = :id"), {"id": stale.id}
    )
    await service.append_message(db_session, stale, "user", [{"type": "text", "text": "Route"}])
    await db_session.commit()
    assert (await _sessions(a, tid))[sid]["title"] == "Packing"


async def test_an_older_untitled_chat_stays_untitled(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("ok"), reply("ok")]
    assert (await send_message(a, sid, "First question")).status_code == 200
    # a chat from before titling: it has messages but no title
    await db_session.execute(
        text("UPDATE chat_sessions SET title = NULL WHERE id = :id"), {"id": uuid.UUID(sid)}
    )
    await db_session.commit()
    db_session.expire_all()
    assert (await send_message(a, sid, "Second question")).status_code == 200
    assert (await _sessions(a, tid))[sid]["title"] is None


# --- rename -----------------------------------------------------------------------------


async def test_rename_trims_and_keeps_the_list_order(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session, ai=False)
    other = await _new_chat(a, tid)
    for chat_id, hours in ((sid, 2), (other, 1)):
        await db_session.execute(
            text(
                "UPDATE chat_sessions SET last_message_at = now() - make_interval(hours => :h) "
                "WHERE id = :id"
            ),
            {"h": hours, "id": uuid.UUID(chat_id)},
        )
    await db_session.commit()
    db_session.expire_all()
    before = await _sessions(a, tid)
    r = await _rename(a, sid, "  " + "n" * 200 + "  ")
    assert r.status_code == 200, r.text
    assert r.json()["title"] == "n" * 200
    assert r.json()["last_message_at"] == before[sid]["last_message_at"]
    assert r.json()["turn_running"] is False
    after = await _sessions(a, tid)
    assert list(after) == [other, sid]
    assert after[sid]["title"] == "n" * 200


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"title": None},
        {"title": ""},
        {"title": "   \n "},
        {"title": "n" * 201},
        {"title": "a\x00b"},
        {"title": "ok", "user_id": str(uuid.uuid4())},
    ],
)
async def test_rename_rejects_bad_titles(make_actor, db_session, body) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session, ai=False)
    r = await a.patch(f"/api/chat-sessions/{sid}", body)
    assert r.status_code == 422, r.text
    assert (await _sessions(a, tid))[sid]["title"] is None


@pytest.mark.parametrize("role", ["owner", "editor", "viewer", None])
async def test_rename_of_another_users_chat_is_404(make_actor, db_session, role) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session, ai=False)
    b = await make_actor("b@example.com")
    if role is not None:
        r = await a.invite(tid, "b@example.com", role)
        assert r.status_code in (200, 201), r.text
        assert (await b.get(f"/api/trips/{tid}")).status_code == 200
    assert (await _rename(b, sid, "Mine now")).status_code == 404
    assert (await _sessions(a, tid))[sid]["title"] is None


async def test_rename_without_a_session_is_401(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session, ai=False)
    headers = a._headers()
    a.client.cookies.clear()
    r = await a.client.patch(f"/api/chat-sessions/{sid}", json={"title": "x"}, headers=headers)
    assert r.status_code == 401


# --- isolation between chats ------------------------------------------------------------


async def test_a_second_chat_gets_the_trip_context_and_nothing_of_the_first(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("Take the zebra raincoat"), reply("ok")]
    assert (await send_message(a, sid, "Remember my giraffe suitcase")).status_code == 200
    second = await _new_chat(a, tid)
    assert (await send_message(a, second, "Where to eat?")).status_code == 200
    request = llm.requests[-1].model_dump_json()
    assert "Portugal" in request and "Days: 2; stops: 1" in request
    assert "Where to eat?" in request
    assert "giraffe" not in request and "zebra" not in request
