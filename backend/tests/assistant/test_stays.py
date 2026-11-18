import json
import uuid

from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        if block:
            name, data = block.split("\n", 1)
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def _stay(a, tid, place, nights=2):  # type: ignore[no-untyped-def]
    """`place` needs an external_ref to be usable by a stay without a stop in the trip."""
    place.external_ref = place.external_ref or f"osm:{uuid.uuid4()}"
    await _db(a).commit()
    r = await a.post(f"/api/trips/{tid}/stays", {"place_id": str(place.id), "nights": nights})
    assert r.status_code == 201, r.text
    return r.json()


def _db(a):  # type: ignore[no-untyped-def]
    return a.db


async def _propose(a, llm, sid, stay_id, nights):  # type: ignore[no-untyped-def]
    llm.script = [
        reply(tool("set_stay_nights", "n1", stay_id=stay_id, nights=nights, summary="Longer")),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "stay longer"))
    return events, next((d for n, d in events if n == "proposal"), None)


async def _nights(a, tid):  # type: ignore[no-untyped-def]
    return [(s["nights"], s["id"]) for s in (await a.get(f"/api/trips/{tid}/stays")).json()]


async def test_context_and_get_trip_list_stays(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 3)
    llm.script = [reply("ok")]
    await send_message(a, sid, "hi")
    context = llm.requests[0].messages[-1].content[0].text  # type: ignore[union-attr,index]
    assert "Stays:" in context and "Sintra" in context and "3 nights" in context
    assert stay["id"] in context
    llm.script = [reply(tool("get_trip", "g1")), reply("done")]
    await send_message(a, sid, "overview")
    result = json.dumps(llm.requests[-1].messages[-1].content[0].model_dump())  # type: ignore[union-attr,index]
    assert stay["id"] in result and "nights" in result


async def test_set_stay_nights_confirm_changes_nights(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 2)
    days_before = len((await a.get(f"/api/trips/{tid}/days")).json())
    _, card = await _propose(a, llm, sid, stay["id"], 4)
    assert card is not None and card["status"] == "pending"
    assert card["ops"][0]["op"] == "set_stay_nights"
    assert await _nights(a, tid) == [(2, stay["id"])]  # nothing written before confirm
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    assert await _nights(a, tid) == [(4, stay["id"])]
    assert len((await a.get(f"/api/trips/{tid}/days")).json()) == days_before + 2


async def test_set_stay_nights_reject_leaves_data_unchanged(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 2)
    days_before = (await a.get(f"/api/trips/{tid}/days")).json()
    _, card = await _propose(a, llm, sid, stay["id"], 5)
    assert card is not None
    r = await a.post(f"/api/chat-messages/{card['message_id']}/reject")
    assert r.status_code == 200 and r.json()["proposal_status"] == "rejected"
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 409
    assert await _nights(a, tid) == [(2, stay["id"])]
    assert (await a.get(f"/api/trips/{tid}/days")).json() == days_before


async def test_set_stay_nights_rejects_bad_input(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 2)
    for nights in (0, 61, -1):
        _, card = await _propose(a, llm, sid, stay["id"], nights)
        assert card is None
    _, card = await _propose(a, llm, sid, stay["id"], 2)  # no change
    assert card is None
    _, card = await _propose(a, llm, sid, str(uuid.uuid4()), 3)  # unknown stay
    assert card is None
    assert await _nights(a, tid) == [(2, stay["id"])]


async def test_stay_of_another_trip_is_not_found(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    t2 = (await a.post("/api/trips", {"title": "Other", "travel_style": "road_trip"})).json()["id"]
    foreign = await _stay(a, t2, other, 2)
    _, card = await _propose(a, llm, sid, foreign["id"], 3)
    assert card is None
    assert await _nights(a, t2) == [(2, foreign["id"])]


async def test_stale_stay_proposal_is_rejected_on_confirm(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 2)
    _, card = await _propose(a, llm, sid, stay["id"], 3)
    assert card is not None
    r = await a.delete(f"/api/trips/{tid}/stays/{stay['id']}?delete_days=true")
    assert r.status_code == 204, r.text
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409
    assert await _nights(a, tid) == []


async def test_viewer_has_no_set_stay_nights_tool(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.assistant.tools.registry import specs_for_role

    assert "set_stay_nights" in {s.name for s in specs_for_role("editor")}
    assert "set_stay_nights" not in {s.name for s in specs_for_role("viewer")}


async def test_shrink_combined_with_ops_on_removed_days_is_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 3)  # days 3-5 belong to the stay
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    last = days[-1]
    llm.script = [
        reply(
            tool(
                "propose_changes",
                "c1",
                summary="Shrink and rename",
                ops=[
                    {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 1},
                    {"op": "rename_day", "day_id": last["id"], "title": "Gone"},
                ],
            )
        ),
        reply("ok"),
    ]
    events = _events(await send_message(a, sid, "shrink"))
    assert not any(n == "proposal" for n, _ in events)
    assert await _nights(a, tid) == [(3, stay["id"])]
    # an op on a surviving day alongside the shrink is fine
    llm.script = [
        reply(
            tool(
                "propose_changes",
                "c2",
                summary="Shrink and rename",
                ops=[
                    {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 1},
                    {"op": "rename_day", "day_id": d1["id"], "title": "Kept"},
                ],
            )
        ),
        reply("ok"),
    ]
    events = _events(await send_message(a, sid, "again"))
    assert any(n == "proposal" for n, _ in events)


async def test_stale_proposal_is_rejected_when_renamed_day_becomes_removed_by_shrink(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 3)  # days 3-5 belong to the stay
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    stay_days = sorted((d for d in days if d["stay_id"] == stay["id"]), key=lambda d: d["position"])
    middle = stay_days[1]  # not the stay's last day, so a shrink to 2 nights keeps it
    llm.script = [
        reply(
            tool(
                "propose_changes",
                "c1",
                summary="Rename and shorter",
                ops=[
                    {"op": "rename_day", "day_id": middle["id"], "title": "Kept"},
                    {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 2},
                ],
            )
        ),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "rename and shorter"))
    card = next((d for n, d in events if n == "proposal"), None)
    assert card is not None and card["status"] == "pending"
    # the trip changes after the proposal: the renamed day moves to the end of the stay,
    # so the proposed shrink to 2 nights would now soft-delete it
    last_position = len(days) - 1
    r = await a.patch(f"/api/trips/{tid}/days/{middle['id']}", {"position": last_position})
    assert r.status_code == 200, r.text
    days_now = (await a.get(f"/api/trips/{tid}/days")).json()
    stay_days_now = sorted(
        (d for d in days_now if d["stay_id"] == stay["id"]), key=lambda d: d["position"]
    )
    assert stay_days_now[-1]["id"] == middle["id"]
    titles_before = sorted(d["title"] or "" for d in days_now)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text
    assert await _nights(a, tid) == [(3, stay["id"])]
    titles_after = sorted(d["title"] or "" for d in (await a.get(f"/api/trips/{tid}/days")).json())
    assert titles_after == titles_before
    assert "Kept" not in titles_after
