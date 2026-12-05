"""Soft-deleted places cannot become poll options, even when they are shared cache places or were
used by a live stop of the trip."""

from datetime import UTC, datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place
from tests.helpers.polls import shared_place
from tests.helpers.trips import _day, _place, _stop, _trip

NOT_FOUND = "place_ids contains a place that does not exist"


async def _soft_delete(db: AsyncSession, place_id: str) -> None:
    place = await db.get(Place, place_id)
    assert place is not None
    place.deleted_at = datetime.now(UTC)
    await db.commit()


async def _create(actor, trip: str, places: list[str]):  # type: ignore[no-untyped-def]
    body = {"question": "Where to sleep?", "place_ids": places}
    return await actor.post(f"/api/trips/{trip}/polls", body)


async def test_rejects_soft_deleted_shared_place_as_option(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    deleted = await shared_place(db_session)
    ok = await shared_place(db_session)
    await _soft_delete(db_session, deleted)
    r = await _create(a, t, [ok, deleted])
    assert r.status_code == 422
    assert r.json()["message"] == NOT_FOUND


async def test_rejects_soft_deleted_private_place_used_by_live_stop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    private = await _place(db_session, "Gone campsite")
    await _stop(a, t, (await _day(a, t))["id"], private)
    await _soft_delete(db_session, private)
    ok = await shared_place(db_session)
    r = await _create(a, t, [private, ok])
    assert r.status_code == 422
    assert r.json()["message"] == NOT_FOUND


async def _poll_with_votes(a, e, t: str, db):  # type: ignore[no-untyped-def]
    from tests.polls.test_api import _opt, _poll

    p1, p2 = await shared_place(db), await shared_place(db)
    poll = await _poll(a, t, [p1, p2])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    assert (await a.post(f"{pu}/vote", {"option_id": _opt(poll, p1)})).status_code == 200
    assert (await e.post(f"{pu}/vote", {"option_id": _opt(poll, p2)})).status_code == 200
    return pu, p1, p2, _opt(poll, p1), _opt(poll, p2)


async def test_option_of_deleted_place_is_unavailable_keeps_votes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    e = await make_actor("e@example.com")
    t = await _trip(a)
    assert (await a.invite(t, "e@example.com", "editor")).status_code in (200, 201)
    pu, p1, p2, o1, o2 = await _poll_with_votes(a, e, t, db_session)
    await _soft_delete(db_session, p1)
    body = (await a.get(pu)).json()
    by_id = {o["id"]: o for o in body["options"]}
    assert by_id[o1]["unavailable"] is True
    assert by_id[o2]["unavailable"] is False
    assert by_id[o1]["votes"] == 1 and body["total_votes"] == 2
    assert body["my_vote_option_id"] == o1
    listed = (await a.get(f"/api/trips/{t}/polls")).json()[0]
    assert next(o for o in listed["options"] if o["id"] == o1)["unavailable"] is True


async def test_refuses_vote_for_unavailable_option_with_409_code(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    e = await make_actor("e@example.com")
    t = await _trip(a)
    assert (await a.invite(t, "e@example.com", "editor")).status_code in (200, 201)
    pu, p1, p2, o1, o2 = await _poll_with_votes(a, e, t, db_session)
    await _soft_delete(db_session, p1)
    r = await e.post(f"{pu}/vote", {"option_id": o1})
    assert r.status_code == 409
    assert r.json()["code"] == "poll_option_unavailable"
    # the earlier vote of e (for o2) is untouched, and voting for a live option still works
    assert (await e.get(pu)).json()["my_vote_option_id"] == o2
    assert (await e.post(f"{pu}/vote", {"option_id": o2})).status_code == 200


async def test_close_with_winner_skips_deleted_leader(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    e = await make_actor("e@example.com")
    t = await _trip(a)
    assert (await a.invite(t, "e@example.com", "editor")).status_code in (200, 201)
    day = await _day(a, t)
    pu, p1, p2, o1, o2 = await _poll_with_votes(a, e, t, db_session)
    await _soft_delete(db_session, p1)
    r = await a.post(f"{pu}/close", {"add_winner_to_day": True, "day_id": day["id"]})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "closed"


async def test_close_with_explicit_unavailable_winner_is_409_and_stays_open(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    e = await make_actor("e@example.com")
    t = await _trip(a)
    assert (await a.invite(t, "e@example.com", "editor")).status_code in (200, 201)
    day = await _day(a, t)
    pu, p1, p2, o1, o2 = await _poll_with_votes(a, e, t, db_session)
    await _soft_delete(db_session, p1)
    body = {"add_winner_to_day": True, "day_id": day["id"], "option_id": o1}
    r = await a.post(f"{pu}/close", body)
    assert r.status_code == 409 and r.json()["code"] == "poll_option_unavailable"
    assert (await a.get(pu)).json()["status"] == "open"
    await _soft_delete(db_session, p2)
    r = await a.post(f"{pu}/close", {"add_winner_to_day": True, "day_id": day["id"]})
    assert r.status_code == 409 and r.json()["code"] == "poll_option_unavailable"
