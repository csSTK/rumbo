import json
import uuid

import pytest
from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.integrations.geocoding import GeocodedPlace, get_geocoder
from rumbo.trips.models import TripMember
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


async def _skeleton_chat(make_actor, db_session, llm, last="2027-05-20"):  # type: ignore[no-untyped-def]
    """A dated trip without stays, a chat session and one place search turn."""
    a = await make_actor("a@example.com")
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    a.client._transport.app.dependency_overrides[get_geocoder] = lambda: CityGeocoder()
    body = {"title": "China", "travel_style": "backpacking", "start_date": "2027-05-01"}
    tid = (await a.post("/api/trips", {**body, "end_date": last})).json()["id"]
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


async def test_shrink_proposal_after_a_day_delete_ends_with_nights_equal_to_live_days(  # type: ignore[no-untyped-def]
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
    assert r.status_code == 200, r.text  # the proposal only needs a live stay
    assert await _live_day_counts(a, tid) == [(2, 2)]


async def test_extend_proposal_after_a_day_delete_ends_with_nights_equal_to_live_days(  # type: ignore[no-untyped-def]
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
    assert r.status_code == 200, r.text
    assert await _live_day_counts(a, tid) == [(5, 5)]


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
