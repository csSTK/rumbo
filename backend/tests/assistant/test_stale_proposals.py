"""Old set_stay_nights and lodging-removal proposals are stale when the live row changed."""

import json
import uuid

import pytest
from sqlalchemy import select, update

from rumbo.assistant.models import ChatMessage
from tests.helpers.assistant import send_message, setup_chat, store_proposal
from tests.helpers.llm import reply, tool


async def _stay(a, db, tid, place, nights):  # type: ignore[no-untyped-def]
    place.external_ref = place.external_ref or f"osm:{uuid.uuid4()}"
    await db.commit()
    r = await a.post(f"/api/trips/{tid}/stays", {"place_id": str(place.id), "nights": nights})
    assert r.status_code == 201, r.text
    return r.json()


async def _nights(a, tid):  # type: ignore[no-untyped-def]
    return [s["nights"] for s in (await a.get(f"/api/trips/{tid}/stays")).json()]


async def _live_days(a, tid) -> int:  # type: ignore[no-untyped-def]
    return len((await a.get(f"/api/trips/{tid}/days")).json())


def _card(response):  # type: ignore[no-untyped-def]
    for block in response.text.strip().split("\n\n"):
        name, data = block.split("\n", 1)
        if name == "event: proposal":
            return json.loads(data.removeprefix("data: "))
    return None


async def test_confirm_is_stale_when_the_stay_grew_since_the_card(
    make_actor, db_session, llm
) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, db_session, tid, other, 2)
    llm.script = [
        reply(tool("set_stay_nights", "n1", stay_id=stay["id"], nights=3, summary="Longer")),
        reply("Please confirm."),
    ]
    card = _card(await send_message(a, sid, "stay longer"))
    assert card is not None
    assert (await a.patch(f"/api/trips/{tid}/stays/{stay['id']}", {"nights": 5})).status_code == 200
    days = await _live_days(a, tid)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text
    assert await _nights(a, tid) == [5]
    assert await _live_days(a, tid) == days


async def test_preview_is_stale_when_the_stay_changed(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, db_session, tid, other, 2)
    llm.script = [
        reply(tool("set_stay_nights", "n1", stay_id=stay["id"], nights=3, summary="Longer")),
        reply("Please confirm."),
    ]
    card = _card(await send_message(a, sid, "stay longer"))
    assert card is not None
    await a.patch(f"/api/trips/{tid}/stays/{stay['id']}", {"nights": 5})
    r = await a.get(f"/api/chat-messages/{card['message_id']}/preview")
    assert r.status_code == 409, r.text


async def test_stored_stay_proposal_without_display_is_stale_only_when_it_shrinks(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, db_session, tid, other, 5)
    op = {"op": "set_stay_nights", "stay_id": stay["id"]}
    shrink = await store_proposal(db_session, sid, [{**op, "nights": 3}])
    days = await _live_days(a, tid)
    assert (await a.post(f"/api/chat-messages/{shrink}/confirm")).status_code == 409
    assert await _nights(a, tid) == [5] and await _live_days(a, tid) == days
    grow = await store_proposal(db_session, sid, [{**op, "nights": 6}])
    assert (await a.post(f"/api/chat-messages/{grow}/confirm")).status_code == 200
    assert await _nights(a, tid) == [6]


async def test_lodging_removal_is_stale_when_the_lodging_place_changed(
    make_actor, db_session, llm
) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    r = await a.post(
        f"/api/trips/{tid}/lodgings", {"place_id": str(place.id), "day_ids": [d1["id"]]}
    )
    assert r.status_code == 201, r.text
    lid = r.json()["id"]
    llm.script = [
        reply(tool("set_lodging", "l1", summary="Drop it", lodging_id=lid, remove=True)),
        reply("Please confirm."),
    ]
    card = _card(await send_message(a, sid, "remove the hotel"))
    assert card is not None
    other.external_ref = other.external_ref or f"osm:{uuid.uuid4()}"
    await db_session.commit()
    r = await a.patch(f"/api/trips/{tid}/lodgings/{lid}", {"place_id": str(other.id)})
    assert r.status_code == 200, r.text
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text
    assert len((await a.get(f"/api/trips/{tid}/lodgings")).json()) == 1


async def test_lodging_removal_is_stale_when_moved_to_another_place_with_the_same_name(
    make_actor, db_session, llm
) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    r = await a.post(
        f"/api/trips/{tid}/lodgings", {"place_id": str(place.id), "day_ids": [d1["id"]]}
    )
    assert r.status_code == 201, r.text
    lid = r.json()["id"]
    llm.script = [
        reply(tool("set_lodging", "l1", summary="Drop it", lodging_id=lid, remove=True)),
        reply("Please confirm."),
    ]
    card = _card(await send_message(a, sid, "remove the hotel"))
    assert card is not None
    other.name = place.name  # a chain hotel: same name, another place
    other.external_ref = other.external_ref or f"osm:{uuid.uuid4()}"
    await db_session.commit()
    r = await a.patch(f"/api/trips/{tid}/lodgings/{lid}", {"place_id": str(other.id)})
    assert r.status_code == 200, r.text
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text
    assert len((await a.get(f"/api/trips/{tid}/lodgings")).json()) == 1


@pytest.mark.parametrize(("renamed", "status"), [(True, 409), (False, 200)])
async def test_old_lodging_removal_without_place_id_compares_the_name(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, renamed, status
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    r = await a.post(
        f"/api/trips/{tid}/lodgings", {"place_id": str(place.id), "day_ids": [d1["id"]]}
    )
    assert r.status_code == 201, r.text
    lid = r.json()["id"]
    llm.script = [
        reply(tool("set_lodging", "l1", summary="Drop it", lodging_id=lid, remove=True)),
        reply("Please confirm."),
    ]
    card = _card(await send_message(a, sid, "remove the hotel"))
    assert card is not None
    message_id = uuid.UUID(card["message_id"])
    proposal = await db_session.scalar(
        select(ChatMessage.proposal).where(ChatMessage.id == message_id)
    )
    del proposal["display"][0]["params"]["place_id"]  # a card from before the id was carried
    await db_session.execute(
        update(ChatMessage).where(ChatMessage.id == message_id).values(proposal=proposal)
    )
    other.name = "Another hotel" if renamed else place.name
    other.external_ref = other.external_ref or f"osm:{uuid.uuid4()}"
    await db_session.commit()
    r = await a.patch(f"/api/trips/{tid}/lodgings/{lid}", {"place_id": str(other.id)})
    assert r.status_code == 200, r.text
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == status, r.text
    assert len((await a.get(f"/api/trips/{tid}/lodgings")).json()) == int(renamed)
