import json
import uuid

import pytest
from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.integrations.geocoding import GeocodedPlace, get_geocoder
from rumbo.trips import stays_service
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import StayCreate
from rumbo.trips.models import Day, Stay, Trip, TripMember
from tests.helpers.ai import KEY
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        if block:
            name, data = block.split("\n", 1)
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def _stay(a, tid, place, nights=2, fill=False):  # type: ignore[no-untyped-def]
    """A stay with all-new days after the existing ones (stay-less days are taken only with
    `fill`, like the REST create). `place` needs an external_ref to be usable by a stay
    without a stop."""
    place.external_ref = place.external_ref or f"osm:{uuid.uuid4()}"
    db = _db(a)
    await db.commit()
    trip = await db.get(Trip, uuid.UUID(tid))
    user = await db.scalar(select(User).where(User.email == "a@example.com"))
    assert trip is not None and user is not None
    access = TripAccess(trip=trip, user=user, role="owner")
    body = StayCreate(place_id=place.id, nights=nights)
    out = await stays_service.create_stay(db, access, None, body, fill_stayless=fill, commit=False)
    await db.commit()
    return out.model_dump(mode="json")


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


async def test_stay_price_tier_in_context_and_get_trip(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.assistant.prompts import SYSTEM_PROMPT
    from rumbo.planner.price_level import price_tier

    tier = price_tier("PT")
    assert tier is not None
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    other.country_code = "ZZ"  # unknown: no tier
    other.location = (-30.0, 0.0)  # open sea, so the point fallback finds no country either
    await _stay(a, tid, other, 2)
    llm.script = [reply("ok")]
    await send_message(a, sid, "hi")
    context = llm.requests[0].messages[-1].content[0].text  # type: ignore[union-attr,index]
    assert "price_tier" not in context
    assert "price_tier" in SYSTEM_PROMPT and "cheapest" in SYSTEM_PROMPT

    other.country_code = "PT"
    other.location = (-9.4, 38.8)
    await _db(a).commit()
    llm.script = [reply("ok")]
    await send_message(a, sid, "hi again")
    context = llm.requests[-1].messages[-1].content[0].text  # type: ignore[union-attr,index]
    stay_line = next(line for line in context.splitlines() if "nights" in line)
    inside = stay_line.split("<untrusted>")[1].split("</untrusted>")[0]
    assert f"price_tier {tier}" in inside
    llm.script = [reply(tool("get_trip", "g1")), reply("done")]
    await send_message(a, sid, "overview")
    result = json.dumps(llm.requests[-1].messages[-1].content[0].model_dump())  # type: ignore[union-attr,index]
    assert f'price_tier\\":{tier}' in result


async def test_home_country_never_in_chat_context_or_stays(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.assistant.prompts import SYSTEM_PROMPT
    from rumbo.planner.price_level import price_ratio

    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    await _stay(a, tid, other, 2)
    user = (await db_session.execute(select(User))).scalars().one()
    user.home_country = "CH"
    await db_session.commit()
    assert price_ratio("CH") is not None
    llm.script = [reply(tool("get_trip", "g1")), reply("done")]
    await send_message(a, sid, "overview")
    texts = [json.dumps(m.model_dump()) for r in llm.requests for m in r.messages]
    blob = "\n".join(texts)
    assert "price_tier" in blob  # the stay tier is sent, the home country is not
    assert "CH" not in blob and str(price_ratio("CH")) not in blob
    assert "home_country" not in blob and "CH" not in SYSTEM_PROMPT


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


async def test_shrink_refuses_ops_that_target_removed_days_but_allows_leaving_them(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 3)  # days 3-5 belong to the stay
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    last = days[-1]
    doomed_stop = (
        await a.post(f"/api/trips/{tid}/days/{last['id']}/stops", {"place_id": str(place.id)})
    ).json()
    shrink = {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 1}
    targets = [
        {"op": "rename_day", "day_id": last["id"], "title": "Gone"},
        {"op": "add_stop", "day_id": last["id"], "place_id": str(place.id)},
        {"op": "move_stop", "stop_id": s1["id"], "day_id": last["id"]},
        {"op": "move_stop", "stop_id": doomed_stop["id"], "position": 0},  # stays there
    ]
    for op in targets:
        card, result = await _propose_ops(a, llm, sid, [shrink, op])
        assert card is None, op
        assert "removes day 5" in result and "day 3" in result, result
    assert await _nights(a, tid) == [(3, stay["id"])]
    # leaving a removed day is fine, and so is an op on a day that stays
    for op in (
        {"op": "remove_stop", "stop_id": doomed_stop["id"]},
        {"op": "move_stop", "stop_id": doomed_stop["id"], "day_id": d1["id"]},
        {"op": "rename_day", "day_id": d1["id"], "title": "Kept"},
    ):
        card, result = await _propose_ops(a, llm, sid, [shrink, op])
        assert card is not None, result


async def _two_stays_with_stops(make_actor, db_session):  # type: ignore[no-untyped-def]
    """Days 1-2 stay-less (d1 holds s1), days 3-5 a stay in Sintra with stops on days 4 and
    5, days 6-7 a stay in Cabo."""
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    first = await _stay(a, tid, other, 3)
    second = await _stay(a, tid, place, 2)
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    stops = []
    for i, (day, note, minutes) in enumerate(
        [(days[3], "bring water", 45), (days[4], "book ahead", 90), (days[4], None, 30)]
    ):
        body = {"place_id": str(place.id), "duration_minutes": minutes, "notes": note}
        r = await a.post(f"/api/trips/{tid}/days/{day['id']}/stops", body)
        assert r.status_code == 201, (i, r.text)
        stops.append(r.json())
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    return a, tid, sid, first, second, days, stops, s1


def _nights_op(stay, nights):  # type: ignore[no-untyped-def]
    return {"op": "set_stay_nights", "stay_id": stay["id"], "nights": nights}


async def test_one_card_shrinks_extends_and_moves_and_one_confirm_applies_all(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, first, second, days, stops, s1 = await _two_stays_with_stops(
        make_actor, db_session
    )
    ops = [
        _nights_op(first, 1),
        _nights_op(second, 3),
        {"op": "move_stop", "stop_id": s1["id"], "day_id": days[1]["id"]},
    ]
    card, _ = await _propose_ops(a, llm, sid, ops)
    assert card is not None
    assert [o["op"] for o in card["ops"]] == [
        "set_stay_nights",
        "set_stay_nights",
        "move_stop",
        "move_stop",
        "move_stop",
        "move_stop",
    ]
    moves = [o["params"] for o in card["ops"][3:]]
    assert [(p["from_day"], p["day"], p["shrink_op"]) for p in moves] == [
        (4, 3, 0),
        (5, 3, 0),
        (5, 3, 0),
    ]
    assert all(p["name"] == "Cabo" for p in moves)
    assert card["ops"][0]["params"]["listed_stops"] == [s["id"] for s in stops]
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    assert await _nights(a, tid) == [(1, first["id"]), (3, second["id"])]
    after = (await a.get(f"/api/trips/{tid}/days")).json()
    assert len(after) == 6
    assert after[1]["stops"][-1]["id"] == s1["id"]
    moved = after[2]["stops"]
    assert after[2]["id"] == days[2]["id"]
    assert [(s["id"], s["notes"], s["duration_minutes"]) for s in moved] == [
        (stops[0]["id"], "bring water", 45),
        (stops[1]["id"], "book ahead", 90),
        (stops[2]["id"], None, 30),
    ]


async def test_move_chosen_by_the_model_replaces_the_server_move(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, first, second, days, stops, s1 = await _two_stays_with_stops(
        make_actor, db_session
    )
    ops = [
        {"op": "move_stop", "stop_id": stops[0]["id"], "day_id": days[0]["id"]},
        {"op": "remove_stop", "stop_id": stops[1]["id"]},
        _nights_op(first, 1),
    ]
    card, _ = await _propose_ops(a, llm, sid, ops)
    assert card is not None
    params = [o["params"] for o in card["ops"]]
    assert [o["op"] for o in card["ops"]][3:] == ["move_stop"]  # only the unaddressed stop
    assert (params[0]["from_day"], params[0]["day"], params[0]["shrink_op"]) == (4, 1, 2)
    assert (params[1]["from_day"], params[1]["shrink_op"]) == (5, 2)
    assert (params[3]["from_day"], params[3]["day"], params[3]["shrink_op"]) == (5, 3, 2)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    after = (await a.get(f"/api/trips/{tid}/days")).json()
    ids = [[s["id"] for s in d["stops"]] for d in after]
    assert ids[0] == [s1["id"], stops[0]["id"]] and ids[2] == [stops[2]["id"]]


async def test_stay_change_tool_result_names_nights_dates_and_end_date(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, first, second, days, stops, s1 = await _two_stays_with_stops(
        make_actor, db_session
    )
    r = await a.patch(f"/api/trips/{tid}", {"start_date": "2027-05-01", "end_date": "2027-05-07"})
    assert r.status_code == 200, r.text
    card, result = await _propose_ops(a, llm, sid, [_nights_op(first, 1), _nights_op(second, 3)])
    assert card is not None
    data = json.loads(result.removeprefix("<tool_data>").removesuffix("</tool_data>"))
    assert data["stays"] == [
        {
            "name": "Sintra",
            "nights": 1,
            "first_day": 3,
            "last_day": 3,
            "arrive": "2027-05-03",
            "leave": "2027-05-04",
        },
        {
            "name": "Cabo",
            "nights": 3,
            "first_day": 4,
            "last_day": 6,
            "arrive": "2027-05-04",
            "leave": "2027-05-07",
        },
    ]
    assert data["trip_end_date"] == "2027-05-06"
    assert data["affected_stops"] == [
        {"name": "Cabo", "from_day": 4, "to_day": 3},
        {"name": "Cabo", "from_day": 5, "to_day": 3},
        {"name": "Cabo", "from_day": 5, "to_day": 3},
    ]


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


def _result(content):  # type: ignore[no-untyped-def]
    return json.loads(content.removeprefix("<tool_data>").removesuffix("</tool_data>"))


async def test_tool_result_matches_the_trip_when_a_stay_without_days_grows(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    r = await a.patch(f"/api/trips/{tid}", {"start_date": "2027-05-01", "end_date": "2027-05-02"})
    assert r.status_code == 200, r.text
    later = await _stay(a, tid, other, 2, fill=True)  # takes the two stay-less days
    # a stay row without days (as sync can store it), ordered before the one above
    bare = Stay(trip_id=uuid.UUID(tid), place_id=place.id, nights=1, position=1)
    row = await db_session.get(Stay, uuid.UUID(later["id"]))
    assert row is not None
    row.position = 1
    bare.position = 0
    await db_session.flush()
    db_session.add(bare)
    await db_session.commit()
    card, result = await _propose_ops(a, llm, sid, [_nights_op({"id": str(bare.id)}, 3)])
    assert card is not None, result
    data = _result(result)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    real = []
    for stay in (await a.get(f"/api/trips/{tid}/stays")).json():
        numbers = [i + 1 for i, d in enumerate(days) if d["stay_id"] == stay["id"]]
        real.append(
            {
                "name": {str(place.id): "Cabo", str(other.id): "Sintra"}[stay["place_id"]],
                "nights": stay["nights"],
                "first_day": numbers[0],
                "last_day": numbers[-1],
                "arrive": f"2027-05-{numbers[0]:02d}",
                "leave": f"2027-05-{numbers[-1] + 1:02d}",
            }
        )
    assert [(s["first_day"], s["last_day"]) for s in real] == [(1, 3), (4, 5)]
    assert data["stays"] == real
    assert data["trip_end_date"] == (await a.get(f"/api/trips/{tid}")).json()["end_date"]


async def _stay_with_more_days_than_nights(make_actor, db_session):  # type: ignore[no-untyped-def]
    """A stay on days 3-5 whose row says 1 night (sync can store the row alone), with a stop
    on day 5."""
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 3)
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    r = await a.post(f"/api/trips/{tid}/days/{days[4]['id']}/stops", {"place_id": str(place.id)})
    assert r.status_code == 201, r.text
    row = await db_session.get(Stay, uuid.UUID(stay["id"]))
    assert row is not None
    row.nights = 1
    await db_session.commit()
    return a, tid, sid, stay, days, r.json(), place


async def test_growth_of_nights_that_removes_live_days_is_shown_as_a_removal(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, stay, days, stop, place = await _stay_with_more_days_than_nights(
        make_actor, db_session
    )
    card, result = await _propose_ops(a, llm, sid, [_nights_op(stay, 2)])  # 1 -> 2, 3 days
    assert card is not None, result
    assert card["ops"][0]["code"] == "set_stay_nights_shrinks"
    assert "removed" in card["ops"][0]["label"]
    assert card["ops"][0]["params"]["listed_stops"] == [stop["id"]]
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    assert r.json()["proposal_applied"]["undo"] is None  # a removed day cannot come back
    after = (await a.get(f"/api/trips/{tid}/days")).json()
    assert len(after) == 4 and [s["id"] for s in after[3]["stops"]] == [stop["id"]]


async def test_unlisted_stop_on_a_live_day_beyond_the_new_nights_is_stale(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, stay, days, stop, place = await _stay_with_more_days_than_nights(
        make_actor, db_session
    )
    card, result = await _propose_ops(a, llm, sid, [_nights_op(stay, 2)])
    assert card is not None, result
    r = await a.post(f"/api/trips/{tid}/days/{days[4]['id']}/stops", {"place_id": str(place.id)})
    assert r.status_code == 201, r.text
    # the shrink alone, so only the list of stops on the removed days can catch it
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm", {"op_indexes": [0]})
    assert r.status_code == 409, r.text
    assert len((await a.get(f"/api/trips/{tid}/days")).json()) == 5


async def test_card_that_removed_nothing_is_stale_once_it_would_remove_days(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 2)
    _, card = await _propose(a, llm, sid, stay["id"], 3)
    assert card is not None
    # two more days join the stay without its nights changing
    for day in (d1, d2):
        row = await db_session.get(Day, uuid.UUID(day["id"]))
        assert row is not None
        row.stay_id = uuid.UUID(stay["id"])
    await db_session.commit()
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text
    assert len((await a.get(f"/api/trips/{tid}/days")).json()) == 4


# add_stay: the assistant builds the stays of a trip


def _city(name: str, ref: str) -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=116.4,
        latitude=39.9,
        address=name,
        country_code="CN",
        timezone="Asia/Shanghai",
        category="city",
        external_ref=ref,
    )


class CityGeocoder:
    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        return [_city("Beijing", "osm:relation/1"), _city("Pingyao", "osm:relation/2")]


async def _skeleton_chat(make_actor, db_session, llm, last="2027-05-20", dated=True):  # type: ignore[no-untyped-def]
    """A trip (dated unless `dated=False`) with `last[-2:]` days and no stays, a chat session
    and one place search turn."""
    a = await make_actor("a@example.com")
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    a.client._transport.app.dependency_overrides[get_geocoder] = lambda: CityGeocoder()
    body = {"title": "China", "travel_style": "backpacking"}
    if dated:
        body |= {"start_date": "2027-05-01", "end_date": last}
    tid = (await a.post("/api/trips", body)).json()["id"]
    for _ in range(int(last[-2:])):
        assert (await a.post(f"/api/trips/{tid}/days", {})).status_code == 201
    sid = (await a.post(f"/api/trips/{tid}/chat-sessions", {})).json()["id"]
    llm.script = [reply(tool("search_places", "s1", query="cities")), reply("Found.")]
    await send_message(a, sid, "find the cities")
    result = llm.requests[-1].messages[-1].content[0].content  # type: ignore[union-attr,index]
    data = json.loads(result.removeprefix("<tool_data>").removesuffix("</tool_data>"))
    ids = {p["name"]: p["place_id"] for p in data["places"]}
    return a, tid, sid, ids


async def _propose_ops(a, llm, sid, ops):  # type: ignore[no-untyped-def]
    llm.script = [
        reply(tool("propose_changes", "p1", summary="Build the route", ops=ops)),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "plan it"))
    card = next((d for n, d in events if n == "proposal"), None)
    last = llm.requests[-1].messages[-1].content[0]
    return card, getattr(last, "content", "")


def _add(place, nights, **extra):  # type: ignore[no-untyped-def]
    return {"op": "add_stay", "place_id": place, "nights": nights, **extra}


async def _day_stays(a, tid):  # type: ignore[no-untyped-def]
    return [d["stay_id"] for d in (await a.get(f"/api/trips/{tid}/days")).json()]


async def test_add_stays_take_the_stayless_days_without_adding_days(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    card, _ = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 5), _add(ids["Pingyao"], 2)])
    assert card is not None and [o["op"] for o in card["ops"]] == ["add_stay", "add_stay"]
    shown = [o["params"] for o in card["ops"]]
    assert [(p["first"], p["last"], p["appended"]) for p in shown] == [(1, 5, 0), (6, 7, 0)]
    assert await _day_stays(a, tid) == [None] * 20  # nothing written before confirm
    assert (await a.get(f"/api/trips/{tid}/stays")).json() == []
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    stays = (await a.get(f"/api/trips/{tid}/stays")).json()
    assert [s["nights"] for s in stays] == [5, 2]
    layout = await _day_stays(a, tid)
    assert layout == [stays[0]["id"]] * 5 + [stays[1]["id"]] * 2 + [None] * 13
    assert (await a.get(f"/api/trips/{tid}")).json()["end_date"] == "2027-05-20"


async def test_add_stay_appends_days_when_stayless_days_run_out(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm, last="2027-05-03")
    card, _ = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 5)])
    assert card is not None
    params = card["ops"][0]["params"]
    assert (params["first"], params["last"], params["appended"]) == (1, 5, 2)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    stay = (await a.get(f"/api/trips/{tid}/stays")).json()[0]
    assert await _day_stays(a, tid) == [stay["id"]] * 5
    assert (await a.get(f"/api/trips/{tid}")).json()["end_date"] == "2027-05-05"


async def test_add_stay_on_an_undated_trip_takes_the_stayless_days_like_apply_will(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(
        make_actor, db_session, llm, last="2027-05-03", dated=False
    )
    card, _ = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 5)])
    assert card is not None
    params = card["ops"][0]["params"]
    assert (params["first"], params["last"], params["appended"]) == (1, 5, 2)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    stay = (await a.get(f"/api/trips/{tid}/stays")).json()[0]
    assert [d["stay_id"] for d in days] == [stay["id"]] * 5


async def test_add_stay_rejects_place_not_from_this_chats_search(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    card, result = await _propose_ops(a, llm, sid, [_add(str(uuid.uuid4()), 2)])
    assert card is None and "Place unknown" in result


async def test_add_stay_mixed_with_day_ops_is_a_tool_error(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    day = (await a.get(f"/api/trips/{tid}/days")).json()[0]
    stop = {"op": "add_stop", "day_id": day["id"], "place_id": ids["Beijing"]}
    card, result = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 2), stop])
    assert card is None and "after the user confirmed" in result
    rename = {"op": "rename_day", "day_id": day["id"], "title": "Arrive"}
    card, result = await _propose_ops(a, llm, sid, [rename, _add(ids["Beijing"], 2)])
    assert card is None and "after the user confirmed" in result
    assert await _day_stays(a, tid) == [None] * 20


@pytest.mark.parametrize(
    ("op", "reason"),
    [
        ({"op": "add_stay", "nights": 2, "place_id": "not-a-uuid"}, "add_stay.place_id"),
        # unknown op: regression guard, it also fails the union on the old code
        ({"op": "add_stays", "nights": 2}, "add_stays"),
        (
            {"op": "add_stay", "nights": 0},
            "add_stay.nights: Input should be greater than or equal to 1",
        ),
        (
            {"op": "add_stay", "nights": 400},
            "add_stay.nights: Input should be less than or equal to 365",
        ),
        ({"op": "add_stay", "nights": 2, "extra": 1}, "add_stay.extra"),
    ],
)
async def test_add_stay_input_is_schema_validated(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, op, reason
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    op = {"place_id": ids["Beijing"], **op}  # a place_id in `op` wins
    card, result = await _propose_ops(a, llm, sid, [op])
    assert card is None and "Invalid arguments" in result and reason in result
    assert (await a.get(f"/api/trips/{tid}/stays")).json() == []


async def test_valid_add_stay_yields_a_card(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    card, _ = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 2)])
    assert card is not None and card["ops"][0]["op"] == "add_stay"


async def test_add_stay_is_stale_when_days_changed_after_propose(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    card, _ = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 3)])
    assert card is not None
    r = await a.post(f"/api/trips/{tid}/stays", {"place_id": ids["Pingyao"], "nights": 2})
    assert r.status_code == 201, r.text  # takes days 1-2 (fill rule)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409
    assert [s["nights"] for s in (await a.get(f"/api/trips/{tid}/stays")).json()] == [2]
    msgs = (await a.get(f"/api/chat-sessions/{sid}/messages")).json()
    assert [m["proposal_status"] for m in msgs if m["proposal"]] == ["rejected"]


async def test_add_stay_confirm_needs_editor_and_membership(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    card, _ = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 3)])
    assert card is not None
    outsider = await make_actor("out@example.com")
    r = await outsider.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 404
    uid = (
        await db_session.execute(select(User.id).where(User.email == "a@example.com"))
    ).scalar_one()
    member = await db_session.get(TripMember, (uuid.UUID(tid), uid))
    assert member is not None
    member.role = "viewer"
    await db_session.commit()
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 403
    member.role = "owner"
    await db_session.commit()
    assert (await a.get(f"/api/trips/{tid}/stays")).json() == []


# a day delete inside a stay lowers the stay's nights (rumbo-11y.111): proposals stay consistent


async def _live_day_counts(a, tid):  # type: ignore[no-untyped-def]
    """(stay nights, number of live days of the stay) per live stay."""
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    return [
        (s["nights"], sum(1 for d in days if d["stay_id"] == s["id"]))
        for s in (await a.get(f"/api/trips/{tid}/stays")).json()
    ]


def _stay_days(days, stay):  # type: ignore[no-untyped-def]
    return sorted((d for d in days if d["stay_id"] == stay["id"]), key=lambda d: d["position"])


async def test_shrink_proposal_after_a_day_delete_is_stale(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 4)
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    _, card = await _propose(a, llm, sid, stay["id"], 2)
    assert card is not None and card["status"] == "pending"
    # the user deletes a middle day of the stay: its nights drop to 3
    middle = _stay_days(days, stay)[1]
    r = await a.delete(f"/api/trips/{tid}/days/{middle['id']}")
    assert r.status_code == 204, r.text
    assert await _live_day_counts(a, tid) == [(3, 3)]
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text  # the card said 4 nights, the stay has 3 now
    assert await _live_day_counts(a, tid) == [(3, 3)]


async def test_extend_proposal_after_a_day_delete_is_stale(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 3)
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    _, card = await _propose(a, llm, sid, stay["id"], 5)
    assert card is not None
    r = await a.delete(f"/api/trips/{tid}/days/{_stay_days(days, stay)[-1]['id']}")
    assert r.status_code == 204, r.text
    assert await _live_day_counts(a, tid) == [(2, 2)]
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text  # the card said 3 nights, the stay has 2 now
    assert await _live_day_counts(a, tid) == [(2, 2)]


async def test_proposal_for_a_stay_emptied_by_day_deletes_is_stale_not_a_500(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 2)
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    _, card = await _propose(a, llm, sid, stay["id"], 3)
    assert card is not None
    for day in _stay_days(days, stay):  # the last delete soft-deletes the emptied stay
        assert (await a.delete(f"/api/trips/{tid}/days/{day['id']}")).status_code == 204
    assert await _nights(a, tid) == []
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409, r.text
    assert await _nights(a, tid) == []
    assert len((await a.get(f"/api/trips/{tid}/days")).json()) == 2  # only the two untouched days


async def test_confirmed_shrink_leaves_nights_equal_to_live_days_and_days_gone(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 4)
    _, card = await _propose(a, llm, sid, stay["id"], 1)
    assert card is not None
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    assert await _live_day_counts(a, tid) == [(1, 1)]
    assert len((await a.get(f"/api/trips/{tid}/days")).json()) == 3  # two own days + one night


async def test_live_shrink_proposal_event_carries_stay_and_stop_ids(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, first, _second, _days, stops, _s1 = await _two_stays_with_stops(
        make_actor, db_session
    )
    card, _ = await _propose_ops(a, llm, sid, [_nights_op(first, 1)])
    assert card is not None
    shrink, *moves = card["ops"]
    assert shrink["stay_id"] == first["id"] and "stop_id" not in shrink
    assert [m["stop_id"] for m in moves] == [s["id"] for s in stops]
    assert all("stay_id" not in m for m in moves)


async def _outcome_after(a, llm, sid, mid, op_indexes):  # type: ignore[no-untyped-def]
    r = await a.client.post(
        f"/api/chat-messages/{mid}/confirm",
        json={"op_indexes": op_indexes},
        headers=a._headers(),
    )
    assert r.status_code == 200, r.text
    llm.script = [reply("ok")]
    await send_message(a, sid, "and now?")
    [result] = [
        p.content
        for m in llm.requests[-1].messages
        for p in m.content
        if getattr(p, "content", None) and "<proposal_outcome>" in p.content
    ]
    return result.split("<proposal_outcome>")[1]


async def test_outcome_says_unticked_moves_of_an_applied_shrink_lost_their_stop(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, sid, first, second, _days, _stops, _s1 = await _two_stays_with_stops(
        make_actor, db_session
    )
    # ops: shrink first (0), shrink second (1), then the server's moves of both
    card, _ = await _propose_ops(a, llm, sid, [_nights_op(first, 1), _nights_op(second, 1)])
    assert card is not None
    shrink_of = [o["params"].get("shrink_op") for o in card["ops"]]
    mine = [i for i, parent in enumerate(shrink_of) if parent == 0]
    assert len(mine) >= 2
    outcome = await _outcome_after(a, llm, sid, card["message_id"], [0, mine[0]])
    removed = outcome.split("removed with its day")[1]
    for i in mine[1:]:
        assert f"operation {i + 1}: <untrusted>{card['ops'][i]['label']}</untrusted>" in removed
    assert f"operation {mine[0] + 1}:" not in removed
    assert "operation 2:" not in outcome  # the unapplied shrink and its moves stay "the others"
    assert "The others were not applied." in outcome


async def test_outcome_has_no_others_when_only_moves_were_unticked(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, sid, first, _second, _days, _stops, _s1 = await _two_stays_with_stops(
        make_actor, db_session
    )
    card, _ = await _propose_ops(a, llm, sid, [_nights_op(first, 1)])
    assert card is not None
    outcome = await _outcome_after(a, llm, sid, card["message_id"], [0])
    assert "removed with its day" in outcome and "operation 4:" in outcome
    assert "others" not in outcome


async def test_add_stop_on_stayless_days_of_a_dated_trip_asks_for_stays_first(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm, last="2027-05-03")
    day = (await a.get(f"/api/trips/{tid}/days")).json()[0]
    ops = [{"op": "rename_day", "day_id": day["id"], "title": "Beijing"}]
    card, result = await _propose_ops(a, llm, sid, ops)
    assert card is None and "Offer the stays first" in result
    assert (await a.get(f"/api/trips/{tid}/days")).json()[0]["title"] != "Beijing"


async def test_without_stays_flag_lets_day_edits_through_on_a_stayless_dated_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm, last="2027-05-03")
    day = (await a.get(f"/api/trips/{tid}/days")).json()[0]
    llm.script = [
        reply(
            tool(
                "propose_changes",
                "p1",
                summary="Name it",
                without_stays=True,
                ops=[{"op": "rename_day", "day_id": day["id"], "title": "Beijing"}],
            )
        ),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "just rename"))
    assert any(n == "proposal" for n, _ in events)


async def test_day_edits_go_through_once_the_trip_has_a_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm, last="2027-05-03")
    card, _ = await _propose_ops(a, llm, sid, [_add(ids["Beijing"], 2)])
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    day = (await a.get(f"/api/trips/{tid}/days")).json()[2]  # still without a stay
    ops = [{"op": "rename_day", "day_id": day["id"], "title": "Spare"}]
    card, _ = await _propose_ops(a, llm, sid, ops)
    assert card is not None


async def test_undated_trip_without_stays_is_not_asked_for_stays(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    llm.script = [
        reply(
            tool(
                "propose_changes",
                "p1",
                summary="Name it",
                ops=[{"op": "rename_day", "day_id": d1["id"], "title": "Start"}],
            )
        ),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "rename"))
    assert any(n == "proposal" for n, _ in events)


async def test_add_stop_on_a_stayless_dated_trip_asks_for_stays_first(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm, last="2027-05-03")
    day = (await a.get(f"/api/trips/{tid}/days")).json()[0]
    ops = [{"op": "add_stop", "day_id": day["id"], "place_id": ids["Beijing"]}]
    card, result = await _propose_ops(a, llm, sid, ops)
    assert card is None and "Offer the stays first" in result


async def test_nights_plus_takes_a_kept_day_and_the_card_says_so(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    r = await a.patch(f"/api/trips/{tid}", {"start_date": "2027-05-01", "end_date": "2027-05-02"})
    assert r.status_code == 200, r.text
    first = await _stay(a, tid, other, 1, fill=True)  # day 1; day 2 stays without a stay
    before = [d["id"] for d in (await a.get(f"/api/trips/{tid}/days")).json()]
    assert len(before) == 2
    card, result = await _propose_ops(a, llm, sid, [_nights_op(first, 2)])
    assert card is not None, result
    data = _result(result)
    assert data["trip_end_date"] == "2027-05-02"
    assert [(s["first_day"], s["last_day"]) for s in data["stays"]] == [(1, 2)]
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    assert [d["id"] for d in days] == before
    assert [d["stay_id"] for d in days] == [first["id"]] * 2
    assert (await a.get(f"/api/trips/{tid}")).json()["end_date"] == data["trip_end_date"]
