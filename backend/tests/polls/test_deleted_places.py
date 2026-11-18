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
