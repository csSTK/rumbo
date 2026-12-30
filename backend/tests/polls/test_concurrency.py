"""Poll votes racing each other and a close, on real connections with committed rows.

The interleaving is forced, not left to timing: `_get_poll` is wrapped so a chosen caller
pauses right after it took (or skipped) the row lock, and the other caller is started while
the first is held. With the lock the second one waits for the first to commit; without it
both run through and the assertions below fail.
"""

import asyncio
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.polls import service
from rumbo.polls.models import Poll, PollOption, PollVote
from rumbo.polls.schemas import CloseRequest, PollOut
from rumbo.trips import service as trips_service
from rumbo.trips.access import get_trip_access
from rumbo.trips.models import Place, Trip, TripMember

Factory = async_sessionmaker[Any]
Ids = tuple[uuid.UUID, uuid.UUID, uuid.UUID, list[uuid.UUID], list[uuid.UUID]]


@pytest.fixture
async def committed(database_url: str) -> AsyncIterator[tuple[Factory, Ids]]:
    """(factory, (user, trip, poll, option ids, place ids)), all committed, removed afterwards."""
    engine: AsyncEngine = create_async_engine(database_url, poolclass=NullPool)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as db:
        user = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
        places = [
            Place(name=f"P{i}", location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon")
            for i in range(2)
        ]
        trip = Trip(title="T", travel_style="road_trip")
        db.add_all([user, trip, *places])
        await db.flush()
        db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
        poll = Poll(trip_id=trip.id, created_by_user_id=user.id, question="Where?")
        db.add(poll)
        await db.flush()
        options = [
            PollOption(poll_id=poll.id, place_id=p.id, position=i) for i, p in enumerate(places)
        ]
        db.add_all(options)
        await db.commit()
        ids = (user.id, trip.id, poll.id, [o.id for o in options], [p.id for p in places])
    yield factory, ids
    async with factory() as db:
        await db.execute(delete(Trip).where(Trip.id == ids[1]))  # cascades polls, options, votes
        await db.execute(delete(Place).where(Place.id.in_(ids[4])))
        await db.execute(delete(User).where(User.id == ids[0]))
        await db.commit()
    await engine.dispose()


async def _vote(factory: Factory, ids: Ids, option: uuid.UUID) -> PollOut:
    async with factory() as db:
        user = await db.get(User, ids[0])
        assert user is not None
        access = await get_trip_access(db, user, ids[1], "viewer")
        return await service.vote(db, access, ids[2], option)


async def _unvote(factory: Factory, ids: Ids) -> PollOut:
    async with factory() as db:
        user = await db.get(User, ids[0])
        assert user is not None
        access = await get_trip_access(db, user, ids[1], "viewer")
        return await service.unvote(db, access, ids[2])


async def _seed_vote(factory: Factory, ids: Ids, option: uuid.UUID) -> None:
    async with factory() as db:
        db.add(PollVote(poll_id=ids[2], user_id=ids[0], option_id=option))
        await db.commit()


async def _close(factory: Factory, ids: Ids) -> PollOut:
    async with factory() as db:
        user = await db.get(User, ids[0])
        assert user is not None
        access = await get_trip_access(db, user, ids[1], "editor")
        return await service.close_poll(db, access, None, ids[2], CloseRequest())  # type: ignore[arg-type]


async def _status(call: Awaitable[PollOut]) -> int:
    try:
        await call
    except HTTPException as exc:
        return exc.status_code
    return 200


async def _votes(factory: Factory, ids: Ids) -> list[PollVote]:
    async with factory() as db:
        return list(await db.scalars(select(PollVote).where(PollVote.poll_id == ids[2])))


async def _lock_waiting(factory: Factory) -> bool:
    async with factory() as db:
        n = await db.scalar(
            text(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
                "AND wait_event_type = 'Lock'"
            )
        )
    return bool(n)


async def _blocked_or(factory: Factory, done: Callable[[], bool]) -> None:
    """Return once another caller waits on a row lock (the lock works) or `done()` (it does not)."""
    async with asyncio.timeout(30):
        while not done() and not await _lock_waiting(factory):  # noqa: ASYNC110
            await asyncio.sleep(0.05)


def _gate_after_get_poll(
    monkeypatch: pytest.MonkeyPatch, pause: Callable[[int], bool]
) -> tuple[asyncio.Event, asyncio.Event]:
    """Pause the n-th `_get_poll` caller (counted from 0) after it returned.

    Returns (entered, release): `entered` is set once the caller is paused (holding the row lock
    when the code takes it), the caller continues after `release` is set.
    """
    real = service._get_poll
    entered, release = asyncio.Event(), asyncio.Event()
    calls = 0

    async def wrapped(*args: Any, **kwargs: Any) -> Poll:
        nonlocal calls
        poll = await real(*args, **kwargs)
        n, calls = calls, calls + 1
        if pause(n):
            entered.set()
            await release.wait()
        return poll

    monkeypatch.setattr(service, "_get_poll", wrapped)
    return entered, release


async def test_two_concurrent_votes_by_one_user_leave_one_vote_row(
    committed: tuple[Factory, Ids], monkeypatch: pytest.MonkeyPatch
) -> None:
    factory, ids = committed
    options = ids[3]
    # Both callers meet right before their commit, after each has read the user's vote ("none
    # yet") and queued its insert: unlocked, both insert. Locked, the second one is still waiting
    # for the row lock, so the first goes on alone and the second then replaces its vote.
    real = AsyncSession.commit
    arrived = 0
    both = asyncio.Event()

    async def meet(self: AsyncSession) -> None:
        nonlocal arrived
        arrived += 1
        if arrived <= 2:
            if arrived == 2:
                both.set()
            await _blocked_or(factory, both.is_set)
        await real(self)

    monkeypatch.setattr(AsyncSession, "commit", meet)
    first, second = await asyncio.gather(
        _vote(factory, ids, options[0]), _vote(factory, ids, options[1])
    )
    rows = await _votes(factory, ids)
    assert len(rows) == 1
    assert rows[0].user_id == ids[0]
    # The later vote replaced the earlier one: the poll shows exactly one vote in total.
    assert {first.total_votes, second.total_votes} == {1}


async def test_vote_then_racing_close_counts_the_vote_in_the_closed_tally(
    committed: tuple[Factory, Ids], monkeypatch: pytest.MonkeyPatch
) -> None:
    factory, ids = committed
    entered, release = _gate_after_get_poll(monkeypatch, lambda n: n == 0)
    vote = asyncio.create_task(_vote(factory, ids, ids[3][0]))
    await asyncio.wait_for(entered.wait(), 5)  # the vote holds the poll row, not yet committed
    close = asyncio.create_task(_close(factory, ids))
    await _blocked_or(factory, close.done)  # the close waits on the lock (unlocked: it finishes)
    release.set()
    voted, closed = await asyncio.gather(vote, close)
    assert voted.total_votes == 1
    assert closed.status == "closed"
    assert closed.total_votes == 1
    assert [o.votes for o in closed.options] == [1, 0]
    assert len(await _votes(factory, ids)) == 1


async def test_close_then_racing_vote_is_refused_and_leaves_no_row(
    committed: tuple[Factory, Ids], monkeypatch: pytest.MonkeyPatch
) -> None:
    factory, ids = committed
    entered, release = _gate_after_get_poll(monkeypatch, lambda n: n == 0)
    close = asyncio.create_task(_close(factory, ids))
    await asyncio.wait_for(entered.wait(), 5)  # the close holds the poll row, not yet committed
    vote = asyncio.create_task(_status(_vote(factory, ids, ids[3][0])))
    await _blocked_or(factory, vote.done)  # the vote waits on the lock (unlocked: it finishes)
    release.set()
    closed, vote_status = await asyncio.gather(close, vote)
    assert closed.status == "closed"
    assert vote_status == 409
    assert await _votes(factory, ids) == []
    async with factory() as db:
        poll = await db.get(Poll, ids[2])
    assert poll is not None and poll.status == "closed"


async def test_unvote_then_racing_close_tally_matches_the_vote_rows(
    committed: tuple[Factory, Ids], monkeypatch: pytest.MonkeyPatch
) -> None:
    factory, ids = committed
    await _seed_vote(factory, ids, ids[3][0])
    entered, release = _gate_after_get_poll(monkeypatch, lambda n: n == 0)
    unvote = asyncio.create_task(_unvote(factory, ids))
    await asyncio.wait_for(entered.wait(), 5)  # the unvote holds the poll row, not yet committed
    close = asyncio.create_task(_close(factory, ids))
    await _blocked_or(factory, close.done)  # the close waits on the lock (unlocked: it finishes)
    release.set()
    unvoted, closed = await asyncio.gather(unvote, close)
    assert unvoted.total_votes == 0
    assert closed.status == "closed"
    # The close ran after the unvote committed, so its tally is the stored rows (none).
    assert closed.total_votes == len(await _votes(factory, ids)) == 0
    assert [o.votes for o in closed.options] == [0, 0]


async def test_close_then_racing_unvote_is_refused_and_keeps_the_counted_vote(
    committed: tuple[Factory, Ids], monkeypatch: pytest.MonkeyPatch
) -> None:
    factory, ids = committed
    await _seed_vote(factory, ids, ids[3][0])
    entered, release = _gate_after_get_poll(monkeypatch, lambda n: n == 0)
    close = asyncio.create_task(_close(factory, ids))
    await asyncio.wait_for(entered.wait(), 5)  # the close holds the poll row, not yet committed
    unvote = asyncio.create_task(_status(_unvote(factory, ids)))
    await _blocked_or(factory, unvote.done)  # the unvote waits on the lock (unlocked: it finishes)
    release.set()
    closed, unvote_status = await asyncio.gather(close, unvote)
    assert closed.status == "closed"
    assert unvote_status == 409
    assert closed.total_votes == len(await _votes(factory, ids)) == 1


async def test_vote_racing_member_removal_leaves_no_vote_of_the_removed_member(
    committed: tuple[Factory, Ids], monkeypatch: pytest.MonkeyPatch
) -> None:
    factory, ids = committed
    async with factory() as db:
        member = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
        db.add(member)
        await db.flush()
        db.add(TripMember(trip_id=ids[1], user_id=member.id, role="editor"))
        await db.commit()
        member_id = member.id

    # The vote pauses right before its commit: membership checked and share-locked, vote row
    # inserted but not visible to the removal's delete of the member's votes.
    real = AsyncSession.commit
    entered, release = asyncio.Event(), asyncio.Event()

    async def pausing(self: AsyncSession) -> None:
        if self.info.get("pause"):
            entered.set()
            await release.wait()
        await real(self)

    monkeypatch.setattr(AsyncSession, "commit", pausing)

    async def vote_as_member() -> int:
        async with factory() as db:
            db.info["pause"] = True
            user = await db.get(User, member_id)
            assert user is not None
            access = await get_trip_access(db, user, ids[1], "viewer")
            return await _status(service.vote(db, access, ids[2], ids[3][0]))

    async def remove() -> None:
        async with factory() as db:
            owner = await db.get(User, ids[0])
            assert owner is not None
            access = await get_trip_access(db, owner, ids[1], "owner")
            await trips_service.remove_member(db, access, member_id)

    vote = asyncio.create_task(vote_as_member())
    removal: asyncio.Task[None] | None = None
    try:
        await asyncio.wait_for(entered.wait(), 10)
        removal = asyncio.create_task(remove())
        await _blocked_or(factory, removal.done)  # the removal waits for the in-flight vote
        assert not removal.done()
        release.set()
        status, _ = await asyncio.wait_for(asyncio.gather(vote, removal), 30)
        assert status == 200  # the vote committed first and the removal cleared it
        assert [r for r in await _votes(factory, ids) if r.user_id == member_id] == []
        async with factory() as db:
            assert await db.get(TripMember, (ids[1], member_id)) is None
    finally:
        # Never leave the paused vote holding its locks: the cleanup below would wait on them.
        release.set()
        pending = [t for t in (vote, removal) if t is not None]
        done, still = await asyncio.wait(pending, timeout=10)
        for t in still:
            t.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        async with factory() as db:
            await db.execute(delete(User).where(User.id == member_id))
            await db.commit()
