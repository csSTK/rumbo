"""Group voting. Online only (not part of the sync API).

One vote per member per poll: voting again replaces the previous vote. Poll rows are locked
(`FOR UPDATE`) for votes and closing, so a vote can never land after a close. Closing with
`add_winner_to_day` creates the winning stop through the itinerary services in ONE transaction
with the status change (all or nothing); legs are routed after the commit.

Winner: the option with the most votes. A tie (including no votes at all) is 409 unless the
closer names the winner with `option_id`, which also overrides the vote count.
"""

import logging
import uuid
from typing import Any, cast

from fastapi import HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.routing import Router, RoutingNotConfiguredError
from rumbo.polls.models import Poll, PollOption, PollVote
from rumbo.polls.schemas import CloseRequest, PollCreate, PollOptionOut, PollOut
from rumbo.trips import itinerary_service, legs
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import PlaceBrief, StopCreate
from rumbo.trips.models import Day, Place
from rumbo.trips.places import usable_in_trip

logger = logging.getLogger(__name__)


class _AtomicSession:
    """Session proxy for the itinerary services: their `commit()` only flushes, so the stop and
    the poll status form ONE transaction that `close_poll` commits (or rolls back)."""

    def __init__(self, db: AsyncSession) -> None:
        self._db = db

    async def commit(self) -> None:
        await self._db.flush()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._db, name)


class _DeferRouting:
    """Leg routing runs after the commit, not inside the transaction."""

    async def route(self, *args: Any, **kwargs: Any) -> Any:
        raise RoutingNotConfiguredError("deferred")


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Poll not found")


def _invalid(message: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, message)


def _conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


async def _live_day(db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID) -> Day | None:
    return await db.scalar(
        select(Day).where(Day.id == day_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
    )


async def _get_poll(
    db: AsyncSession, trip_id: uuid.UUID, poll_id: uuid.UUID, *, lock: bool = False
) -> Poll:
    query = select(Poll).where(Poll.id == poll_id, Poll.trip_id == trip_id)
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    poll = await db.scalar(query)
    if poll is None:
        raise _not_found()
    return poll


async def _outs(db: AsyncSession, access: TripAccess, polls: list[Poll]) -> list[PollOut]:
    if not polls:
        return []
    ids = [p.id for p in polls]
    options = list(
        await db.scalars(
            select(PollOption)
            .where(PollOption.poll_id.in_(ids))
            .order_by(PollOption.position, PollOption.id)
            .execution_options(populate_existing=True)
        )
    )
    places = {
        p.id: p
        for p in await db.scalars(select(Place).where(Place.id.in_({o.place_id for o in options})))
    }
    counts = {
        oid: n
        for oid, n in (
            await db.execute(
                select(PollVote.option_id, func.count())
                .where(PollVote.poll_id.in_(ids))
                .group_by(PollVote.option_id)
            )
        ).all()
    }
    mine = {
        pid: oid
        for pid, oid in (
            await db.execute(
                select(PollVote.poll_id, PollVote.option_id).where(
                    PollVote.poll_id.in_(ids), PollVote.user_id == access.user.id
                )
            )
        ).all()
    }
    live_days = set(
        await db.scalars(
            select(Day.id).where(
                Day.id.in_({p.day_id for p in polls if p.day_id}), Day.deleted_at.is_(None)
            )
        )
    )
    outs = []
    for poll in polls:
        opts = []
        for o in (o for o in options if o.poll_id == poll.id):
            place = places[o.place_id]
            lon, lat = place.location
            brief = PlaceBrief(
                id=place.id,
                name=place.name,
                longitude=lon,
                latitude=lat,
                country_code=place.country_code,
            )
            opts.append(PollOptionOut(id=o.id, place=brief, votes=counts.get(o.id, 0)))
        outs.append(
            PollOut(
                id=poll.id,
                trip_id=poll.trip_id,
                day_id=poll.day_id if poll.day_id in live_days else None,
                question=poll.question,
                status=cast(Any, poll.status),
                created_by_user_id=poll.created_by_user_id,
                created_at=poll.created_at,
                options=opts,
                total_votes=sum(o.votes for o in opts),
                my_vote_option_id=mine.get(poll.id),
            )
        )
    return outs


async def _out(db: AsyncSession, access: TripAccess, poll: Poll) -> PollOut:
    return (await _outs(db, access, [poll]))[0]


async def list_polls(db: AsyncSession, access: TripAccess) -> list[PollOut]:
    polls = list(
        await db.scalars(
            select(Poll)
            .where(Poll.trip_id == access.trip.id)
            .order_by(Poll.created_at.desc(), Poll.id)
        )
    )
    return await _outs(db, access, polls)


async def get_poll(db: AsyncSession, access: TripAccess, poll_id: uuid.UUID) -> PollOut:
    return await _out(db, access, await _get_poll(db, access.trip.id, poll_id))


async def create_poll(db: AsyncSession, access: TripAccess, body: PollCreate) -> PollOut:
    if len(set(body.place_ids)) != len(body.place_ids):
        raise _invalid("place_ids must be distinct")
    if body.day_id is not None and await _live_day(db, access.trip.id, body.day_id) is None:
        raise _invalid("day_id does not belong to this trip")
    # Same policy as bookings: private places of other users (or only in deleted stops) read as
    # nonexistent, so a poll cannot leak their name or coordinates.
    for place_id in body.place_ids:
        if not await usable_in_trip(db, access.trip.id, place_id):
            raise _invalid("place_ids contains a place that does not exist")
    poll = Poll(
        trip_id=access.trip.id,
        day_id=body.day_id,
        created_by_user_id=access.user.id,
        question=body.question,
    )
    db.add(poll)
    await db.flush()
    db.add_all(
        PollOption(poll_id=poll.id, place_id=pid, position=pos)
        for pos, pid in enumerate(body.place_ids)
    )
    await db.commit()
    await db.refresh(poll)
    return await _out(db, access, poll)


async def delete_poll(db: AsyncSession, access: TripAccess, poll_id: uuid.UUID) -> None:
    poll = await _get_poll(db, access.trip.id, poll_id)
    await db.delete(poll)
    await db.commit()


async def vote(
    db: AsyncSession, access: TripAccess, poll_id: uuid.UUID, option_id: uuid.UUID
) -> PollOut:
    poll = await _get_poll(db, access.trip.id, poll_id, lock=True)
    if poll.status != "open":
        await db.rollback()
        raise _conflict("This poll is closed")
    option = await db.scalar(
        select(PollOption).where(PollOption.id == option_id, PollOption.poll_id == poll.id)
    )
    if option is None:
        await db.rollback()
        raise _invalid("option_id is not an option of this poll")
    existing = await db.scalar(
        select(PollVote)
        .where(PollVote.poll_id == poll.id, PollVote.user_id == access.user.id)
        .execution_options(populate_existing=True)
    )
    if existing is None:
        db.add(PollVote(poll_id=poll.id, user_id=access.user.id, option_id=option.id))
    else:
        existing.option_id = option.id
    await db.commit()
    return await _out(db, access, poll)


async def unvote(db: AsyncSession, access: TripAccess, poll_id: uuid.UUID) -> PollOut:
    poll = await _get_poll(db, access.trip.id, poll_id, lock=True)
    if poll.status != "open":
        await db.rollback()
        raise _conflict("This poll is closed")
    existing = await db.scalar(
        select(PollVote).where(PollVote.poll_id == poll.id, PollVote.user_id == access.user.id)
    )
    if existing is not None:
        await db.delete(existing)
    await db.commit()
    return await _out(db, access, poll)


async def _winner(db: AsyncSession, poll: Poll, option_id: uuid.UUID | None) -> PollOption:
    options = list(await db.scalars(select(PollOption).where(PollOption.poll_id == poll.id)))
    if option_id is not None:
        chosen = next((o for o in options if o.id == option_id), None)
        if chosen is None:
            raise _invalid("option_id is not an option of this poll")
        return chosen
    rows = await db.execute(
        select(PollVote.option_id, func.count())
        .where(PollVote.poll_id == poll.id)
        .group_by(PollVote.option_id)
    )
    counts = {oid: n for oid, n in rows.all()}
    top = max((counts.get(o.id, 0) for o in options), default=0)
    leaders = [o for o in options if counts.get(o.id, 0) == top]
    if len(leaders) != 1:
        raise _conflict("The vote is tied (or empty): choose the winner with option_id")
    return leaders[0]


async def close_poll(
    db: AsyncSession,
    access: TripAccess,
    routing: Router,
    poll_id: uuid.UUID,
    body: CloseRequest,
) -> PollOut:
    trip_id = access.trip.id
    poll = await _get_poll(db, trip_id, poll_id, lock=True)
    try:
        if poll.status != "open":
            raise _conflict("This poll is already closed")
        if not body.add_winner_to_day:
            poll.status = "closed"
            await db.commit()
            return await _out(db, access, poll)

        day = await _live_day(db, trip_id, body.day_id or poll.day_id or uuid.uuid4())
        if day is None:
            raise _invalid("A day of this trip is needed to add the winner")
        winner = await _winner(db, poll, body.option_id)
    except HTTPException:
        await db.rollback()
        raise

    atomic = cast(AsyncSession, _AtomicSession(db))
    deferred = cast(Router, _DeferRouting())
    before = await legs.snapshot(db, trip_id)
    try:
        await itinerary_service.create_stop(
            atomic, access, deferred, day.id, StopCreate(place_id=winner.place_id)
        )
        poll.status = "closed"
        new_pairs = [p for p in await legs.consecutive_pairs(db, trip_id) if p.key not in before]
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    try:
        await legs.compute(db, access.trip, routing, new_pairs)
    except Exception as exc:  # derived data; the stop is already saved
        logger.warning("Leg routing after poll close failed: %s", type(exc).__name__)
    await db.refresh(poll)
    return await _out(db, access, poll)
