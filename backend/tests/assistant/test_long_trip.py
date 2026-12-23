"""Long trips: get_trip pages its days so every day id is reachable, and a tool result that is
too long is shortened to valid JSON."""

import json

import pytest

from rumbo.assistant.chat import MAX_TOOL_RESULT_CHARS, _shorten
from rumbo.assistant.prompts import SYSTEM_PROMPT
from rumbo.assistant.tools import run_tool
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip, TripMember

from .test_tools import _ctx, _user


async def _long_trip(db, user, n_days: int):  # type: ignore[no-untyped-def]
    t = Trip(title="Around the world", travel_style="backpacking", start_date=None)
    db.add(t)
    await db.flush()
    db.add(TripMember(trip_id=t.id, user_id=user.id, role="owner"))
    places = [
        Place(
            name=f"Some quite long place name number {i}",
            location=(i / 10, 10.0),
            country_code="PT",
            timezone="Europe/Lisbon",
        )
        for i in range(8)
    ]
    db.add_all(places)
    await db.flush()
    days: list[Day] = []
    for pos in range(n_days):
        if pos % 3 == 0:
            stay = Stay(
                trip_id=t.id, place_id=places[(pos // 3) % 8].id, position=pos // 3, nights=3
            )
            db.add(stay)
            lodging = Lodging(trip_id=t.id, place_id=places[(pos // 3) % 8].id)
            db.add(lodging)
            await db.flush()
        day = Day(
            trip_id=t.id,
            position=pos,
            title=f"Day title {pos + 1}",
            stay_id=stay.id,
            lodging_id=lodging.id,
        )
        db.add(day)
        days.append(day)
        await db.flush()
        for k in range(3):
            db.add(Stop(day_id=day.id, position=k, place_id=places[(pos + k) % 8].id, kind="sight"))
    await db.flush()
    return t, days


async def _all_day_ids(ctx) -> tuple[set[str], int]:  # type: ignore[no-untyped-def]
    seen: set[str] = set()
    calls = 0
    from_day = 1
    while True:
        r = await run_tool(ctx, "get_trip", {"from_day": from_day} if from_day > 1 else {})
        calls += 1
        assert not r.is_error, r.content
        assert len(r.content) <= MAX_TOOL_RESULT_CHARS
        data = json.loads(r.content)
        seen |= {d["id"] for d in data["days"]}
        if "more_days_from" not in data:
            return seen, calls
        assert data["more_days_from"] > from_day
        from_day = data["more_days_from"]


@pytest.mark.parametrize("n_days", [120, 200])
async def test_get_trip_reaches_every_day_of_a_long_trip(db_session, n_days) -> None:
    u = await _user(db_session)
    t, days = await _long_trip(db_session, u, n_days)
    seen, calls = await _all_day_ids(_ctx(db_session, u, t, "owner"))
    assert seen == {str(d.id) for d in days}
    assert calls <= 10  # fits the 12 tool calls of one message


async def test_get_trip_of_a_short_trip_is_one_unpaged_result(db_session) -> None:
    u = await _user(db_session)
    t, days = await _long_trip(db_session, u, 6)
    r = await run_tool(_ctx(db_session, u, t, "owner"), "get_trip", {})
    data = json.loads(r.content)
    assert len(data["days"]) == 6 and "more_days_from" not in data


def test_oversized_tool_result_is_cut_to_valid_json() -> None:
    cut = _shorten('{"a":"' + "x" * (MAX_TOOL_RESULT_CHARS * 2) + '"}')
    assert len(cut) <= MAX_TOOL_RESULT_CHARS
    assert json.loads(cut)["truncated"] is True
    quoted = _shorten('"' * (MAX_TOOL_RESULT_CHARS * 2))  # escaping doubles the size
    assert len(quoted) <= MAX_TOOL_RESULT_CHARS
    assert json.loads(quoted)["truncated"] is True


def test_prompt_tells_the_model_to_page_long_trips() -> None:
    assert "more_days_from" in " ".join(SYSTEM_PROMPT.split())
