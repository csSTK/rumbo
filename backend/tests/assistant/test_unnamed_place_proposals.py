from sqlalchemy import update

from rumbo.trips.models import Place
from tests.assistant.test_chat import _propose_turn
from tests.helpers.assistant import setup_chat


async def test_proposal_names_an_unnamed_stop_by_its_category(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    await db_session.execute(
        update(Place).where(Place.id == place.id).values(name="", category="dump_station")
    )
    await db_session.commit()
    _mid, events = await _propose_turn(
        a,
        llm,
        sid,
        [
            {"op": "remove_stop", "stop_id": s1["id"]},
            {"op": "add_stop", "day_id": d2["id"], "place_id": str(place.id)},
        ],
    )
    card = next(d for n, d in events if n == "proposal")
    remove, add = card["ops"]
    assert remove["label"] == "Remove Dump station"
    assert remove["params"]["name"] == "Dump station"
    assert add["label"] == "Add Dump station to day 2"
    assert add["params"]["name"] == "Dump station"
