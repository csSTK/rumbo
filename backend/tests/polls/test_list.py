import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.polls.models import Poll
from tests.helpers.polls import shared_place
from tests.helpers.trips import _trip


async def _poll(a, t: str, places: list[str], question: str) -> dict:  # type: ignore[no-untyped-def]
    r = await a.post(f"/api/trips/{t}/polls", {"question": question, "place_ids": places})
    assert r.status_code == 201, r.text
    return r.json()


async def _setup(make_actor, db: AsyncSession):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    ps = [await shared_place(db), await shared_place(db)]
    q1 = await _poll(a, t, ps, "q1")
    q2 = await _poll(a, t, ps, "q2")
    q3 = await _poll(a, t, ps, "q3")
    # All polls of a test share one transaction, so now() gives them one created_at. Set distinct
    # times: q1 oldest, q3 newest. The list is newest first.
    base = datetime(2026, 11, 1, tzinfo=UTC)
    for i, q in enumerate((q1, q2, q3)):
        await db.execute(
            update(Poll)
            .where(Poll.id == uuid.UUID(q["id"]))
            .values(created_at=base + timedelta(hours=i))
        )
    await db.commit()
    # Close q2 (no votes -> tie -> needs option_id) so it is the only closed poll.
    closed = await a.post(
        f"/api/trips/{t}/polls/{q2['id']}/close", {"option_id": q2["options"][0]["id"]}
    )
    assert closed.status_code == 200, closed.text
    return a, t, q1, q2, q3


async def test_default_list_returns_all_polls_newest_first(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, q1, q2, q3 = await _setup(make_actor, db_session)
    r = await a.get(f"/api/trips/{t}/polls")
    assert r.status_code == 200
    assert [x["id"] for x in r.json()] == [q3["id"], q2["id"], q1["id"]]


async def test_status_filters(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, q1, q2, q3 = await _setup(make_actor, db_session)
    open_ = await a.get(f"/api/trips/{t}/polls?status=open")
    assert open_.status_code == 200
    assert [x["id"] for x in open_.json()] == [q3["id"], q1["id"]]
    closed = await a.get(f"/api/trips/{t}/polls?status=closed")
    assert closed.status_code == 200
    assert [x["id"] for x in closed.json()] == [q2["id"]]
    assert all(x["status"] == "closed" for x in closed.json())


async def test_limit_returns_newest_polls(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, q1, q2, q3 = await _setup(make_actor, db_session)
    r = await a.get(f"/api/trips/{t}/polls?limit=2")
    assert r.status_code == 200
    assert [x["id"] for x in r.json()] == [q3["id"], q2["id"]]


async def test_limit_combines_with_status(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, q1, q2, q3 = await _setup(make_actor, db_session)
    r = await a.get(f"/api/trips/{t}/polls?status=open&limit=1")
    assert r.status_code == 200
    assert [x["id"] for x in r.json()] == [q3["id"]]


async def test_invalid_status_and_limit_are_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, q1, q2, q3 = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/polls"
    assert (await a.get(f"{url}?status=archived")).status_code == 422
    assert (await a.get(f"{url}?limit=0")).status_code == 422
    assert (await a.get(f"{url}?limit=-1")).status_code == 422
    assert (await a.get(f"{url}?limit=201")).status_code == 422
    assert (await a.get(f"{url}?limit=many")).status_code == 422
