from sqlalchemy import select

from rumbo.trips.models import RouteLeg
from tests.assistant.test_chat import _propose_turn
from tests.helpers.assistant import setup_chat
from tests.helpers.routing import FakeRouter, _use
from tests.trips.test_trip_destination_api import _cached


async def test_confirm_stores_origin_legs(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    home = await _cached(db_session, "Home")
    r = await a.patch(
        f"/api/trips/{tid}", {"origin_place_id": str(home.id), "vehicle_profile": "car"}
    )
    assert r.status_code == 200, r.text
    ops = [{"op": "add_stop", "day_id": d2["id"], "place_id": str(place.id)}]
    mid, _ = await _propose_turn(a, llm, sid, ops)
    _use(a, FakeRouter())
    r = await a.post(f"/api/chat-messages/{mid}/confirm")
    assert r.status_code == 200, r.text
    ends = await db_session.scalars(
        select(RouteLeg.origin_end).where(
            RouteLeg.trip_id == tid, RouteLeg.deleted_at.is_(None), RouteLeg.origin_end.is_not(None)
        )
    )
    assert sorted(ends) == ["end", "start"]
