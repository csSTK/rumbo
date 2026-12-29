"""Two assistant undos pushed together on a trip without dates: the first one's deletes renumber the
days the second one appended, which is not a change by anyone else, so both apply."""

import uuid

from sqlalchemy import select

from rumbo.trips.models import Day
from tests.assistant.test_partial_confirm import days_of
from tests.assistant.test_stays import _nights, _stay
from tests.assistant.test_undo import confirm
from tests.assistant.test_undo_content import marked, push
from tests.helpers.assistant import setup_chat


async def test_two_undos_of_two_stays_on_an_undated_trip_both_apply(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, _d1, _d2, _s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    first = await _stay(a, tid, other, 2)
    second = await _stay(a, tid, place, 2)
    days_before = len(await days_of(a, tid))
    nights_before = [n for n, _ in await _nights(a, tid)]
    undo_first = await confirm(
        a, db_session, sid, [{"op": "set_stay_nights", "stay_id": first["id"], "nights": 4}]
    )
    undo_second = await confirm(
        a, db_session, sid, [{"op": "set_stay_nights", "stay_id": second["id"], "nights": 4}]
    )
    assert len(await days_of(a, tid)) == days_before + 4
    plan = marked(undo_first["undo"]) + marked(undo_second["undo"])
    results = await push(a, plan)
    assert [(r["status"], r.get("code")) for r in results] == [("applied", None)] * len(results)
    assert len(await days_of(a, tid)) == days_before
    assert [n for n, _ in await _nights(a, tid)] == nights_before


async def _two_undos(make_actor, db_session):  # type: ignore[no-untyped-def]
    a, tid, _d1, _d2, _s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    first = await _stay(a, tid, other, 2)
    second = await _stay(a, tid, place, 2)
    undo_first = await confirm(
        a, db_session, sid, [{"op": "set_stay_nights", "stay_id": first["id"], "nights": 4}]
    )
    undo_second = await confirm(
        a, db_session, sid, [{"op": "set_stay_nights", "stay_id": second["id"], "nights": 4}]
    )
    return a, tid, undo_first, undo_second


def _deleted_days(undo: dict) -> list[str]:  # type: ignore[type-arg]
    return [c["id"] for c in undo["undo"] if c["table"] == "days" and c["deleted"]]


async def test_a_second_undo_whose_day_another_member_edited_is_still_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, undo_first, undo_second = await _two_undos(make_actor, db_session)
    edited = uuid.UUID(_deleted_days(undo_second)[0])
    day = await db_session.get(Day, edited)
    assert day is not None
    day.title = "Edited by someone else"  # bumps the version the second undo was made on
    await db_session.commit()
    first_days = _deleted_days(undo_first)
    results = await push(a, marked(undo_first["undo"]) + marked(undo_second["undo"]))
    answers = [(r["status"], r.get("code")) for r in results]
    first_count = len(undo_first["undo"])
    assert answers[:first_count] == [("applied", None)] * first_count
    assert answers[first_count:] == [("rejected", "undo_outdated")] * len(undo_second["undo"])
    live = {d["id"] for d in await days_of(a, tid)}
    assert not live & set(first_days)
    assert str(edited) in live


async def test_an_undo_delete_of_another_trip_is_not_moved_along(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, undo_first, _ = await _two_undos(make_actor, db_session)
    mine = (await a.post("/api/trips", {"title": "Other", "travel_style": "road_trip"})).json()
    other_day = (await a.post(f"/api/trips/{mine['id']}/days", {"title": "x"})).json()
    c = await make_actor("c@example.com")
    theirs = (await c.post("/api/trips", {"title": "Theirs", "travel_style": "road_trip"})).json()
    foreign = Day(trip_id=uuid.UUID(theirs["id"]), position=0)
    db_session.add(foreign)
    await db_session.commit()
    await db_session.refresh(foreign)
    foreign_id, foreign_version = foreign.id, foreign.version

    def delete(day_id, base_version):  # type: ignore[no-untyped-def]
        return {
            "table": "days",
            "id": str(day_id),
            "base_version": base_version,
            "deleted": True,
            "data": {"undo_with": [f"days:{day_id}"]},
        }

    stale = delete(other_day["id"], other_day["version"] + 3)
    results = await push(
        a, [*marked(undo_first["undo"]), stale, delete(foreign_id, foreign_version)]
    )
    count = len(undo_first["undo"])
    assert [r["status"] for r in results[:count]] == ["applied"] * count
    assert (results[count]["status"], results[count]["code"]) == ("rejected", "undo_outdated")
    assert (results[count + 1]["status"], results[count + 1]["code"]) == ("rejected", "not_found")
    kept = await db_session.scalar(
        select(Day).where(Day.id == foreign_id).execution_options(populate_existing=True)
    )
    assert kept is not None and kept.deleted_at is None and kept.version == foreign_version
