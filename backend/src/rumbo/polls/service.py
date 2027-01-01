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
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.routing import Router
from rumbo.notifications.service import create_notification
from rumbo.pois.place_names import place_name
from rumbo.polls.models import Poll, PollOption, PollVote
from rumbo.polls.schemas import CloseRequest, PollCreate, PollOptionOut, PollOut, PollStatus
from rumbo.trips import itinerary_service, legs
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import PlaceBrief, StopCreate
from rumbo.trips.models import Day, Place, TripMember
from rumbo.trips.ordering import invalid
from rumbo.trips.places import usable_in_trip

logger = logging.getLogger(__name__)


# Upper bound for `?limit` on the list endpoint; the default (no limit) returns every poll.
MAX_LIST_LIMIT = 200


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Poll not found")


def _conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


def _unavailable() -> CodedHTTPException:
    return CodedHTTPException(
        status.HTTP_409_CONFLICT,
        "poll_option_unavailable",
        "This option's place is no longer in the trip",
    )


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
                name=place_name(place),
                longitude=lon,
                latitude=lat,
                country_code=place.country_code,
            )
            opts.append(
                PollOptionOut(
                    id=o.id,
                    place=brief,
                    votes=counts.get(o.id, 0),
                    unavailable=place.deleted_at is not None,
                )
            )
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


async def list_polls(
    db: AsyncSession,
    access: TripAccess,
    status: PollStatus | None = None,
    limit: int | None = None,
) -> list[PollOut]:
    """Newest first. `status` filters, `limit` keeps the newest N (None = all)."""
    query = select(Poll).where(Poll.trip_id == access.trip.id)
    if status is not None:
        query = query.where(Poll.status == status)
    query = query.order_by(Poll.created_at.desc(), Poll.id)
    if limit is not None:
        query = query.limit(limit)
    polls = list(await db.scalars(query))
    return await _outs(db, access, polls)


async def get_poll(db: AsyncSession, access: TripAccess, poll_id: uuid.UUID) -> PollOut:
    return await _out(db, access, await _get_poll(db, access.trip.id, poll_id))


async def create_poll(db: AsyncSession, access: TripAccess, body: PollCreate) -> PollOut:
    if len(set(body.place_ids)) != len(body.place_ids):
        raise invalid("place_ids must be distinct")
    if body.day_id is not None and await _live_day(db, access.trip.id, body.day_id) is None:
        raise invalid("day_id does not belong to this trip")
    # Same policy as bookings: private places of other users (or only in deleted stops) read as
    # nonexistent, so a poll cannot leak their name or coordinates.
    for place_id in body.place_ids:
        if not await usable_in_trip(db, access.trip.id, place_id):
            raise invalid("place_ids contains a place that does not exist")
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
    await _notify_members(db, access, "poll_started", poll.day_id)
    await db.commit()
    await db.refresh(poll)
    return await _out(db, access, poll)


async def clear_open_votes(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Drop a leaving or removed member's votes in the trip's open polls (closed polls keep
    their result). The caller holds the trip lock and the
    member row lock (no vote of the member is in flight) and commits."""
    open_polls = select(Poll.id).where(Poll.trip_id == trip_id, Poll.status == "open")
    await db.execute(
        delete(PollVote).where(PollVote.user_id == user_id, PollVote.poll_id.in_(open_polls))
    )


async def delete_poll(db: AsyncSession, access: TripAccess, poll_id: uuid.UUID) -> None:
    poll = await _get_poll(db, access.trip.id, poll_id)
    await db.delete(poll)
    await db.commit()


async def _hold_membership(db: AsyncSession, access: TripAccess) -> None:
    """Re-check, under the poll lock, that the caller is still a member and keep that row
    shared-locked until commit. A removal deletes the member row (after clearing the open
    votes) under the trip lock, so it either waits for this vote to commit and then clears
    it, or has committed already and the vote is refused: no vote outlives its member."""
    member = await db.scalar(
        select(TripMember.user_id)
        .where(TripMember.trip_id == access.trip.id, TripMember.user_id == access.user.id)
        .with_for_update(read=True)
    )
    if member is None:
        await db.rollback()
        raise _not_found()


async def vote(
    db: AsyncSession, access: TripAccess, poll_id: uuid.UUID, option_id: uuid.UUID
) -> PollOut:
    poll = await _get_poll(db, access.trip.id, poll_id, lock=True)
    await _hold_membership(db, access)
    if poll.status != "open":
        await db.rollback()
        raise _conflict("This poll is closed")
    option = await db.scalar(
        select(PollOption).where(PollOption.id == option_id, PollOption.poll_id == poll.id)
    )
    if option is None:
        await db.rollback()
        raise invalid("option_id is not an option of this poll")
    # The place left the trip after the poll was made: its votes stay, new ones are refused.
    place = await db.get(Place, option.place_id)
    if place is not None and place.deleted_at is not None:
        await db.rollback()
        raise _unavailable()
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
    await _hold_membership(db, access)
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
    all_options = list(await db.scalars(select(PollOption).where(PollOption.poll_id == poll.id)))
    gone = set(
        await db.scalars(
            select(Place.id).where(
                Place.id.in_({o.place_id for o in all_options}), Place.deleted_at.is_not(None)
            )
        )
    )
    if option_id is not None:
        chosen = next((o for o in all_options if o.id == option_id), None)
        if chosen is None:
            raise invalid("option_id is not an option of this poll")
        if chosen.place_id in gone:
            raise _unavailable()
        return chosen
    # A deleted place cannot become a stop: it never leads.
    options = [o for o in all_options if o.place_id not in gone]
    if not options:
        raise _unavailable()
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


async def _notify_members(
    db: AsyncSession, access: TripAccess, kind: str, day_id: uuid.UUID | None
) -> None:
    """Queue a notification of `kind` for every member but the acting user (no commit).

    Every role can see polls (viewers read, they just cannot vote), so viewers are notified too.
    A day poll links to its day (`?day=`), a trip-wide poll to the trip.
    """
    url = f"/trips/{access.trip.id}"
    if day_id is not None:
        url += f"?day={day_id}"
    member_ids = await db.scalars(
        select(TripMember.user_id).where(
            TripMember.trip_id == access.trip.id, TripMember.user_id != access.user.id
        )
    )
    for user_id in member_ids.all():
        create_notification(
            db,
            user_id,
            kind,
            access.trip.id,
            {"trip": access.trip.title, "url": url},
        )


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
            await _notify_members(db, access, "poll_closed", poll.day_id)
            await db.commit()
            return await _out(db, access, poll)

        day = await _live_day(db, trip_id, body.day_id or poll.day_id or uuid.uuid4())
        if day is None:
            raise invalid("A day of this trip is needed to add the winner")
        winner = await _winner(db, poll, body.option_id)
    except HTTPException:
        await db.rollback()
        raise

    before = await legs.snapshot(db, trip_id)
    try:
        await itinerary_service.create_stop(
            db, access, None, day.id, StopCreate(place_id=winner.place_id), commit=False
        )
        poll.status = "closed"
        # The winner's day (validated by _live_day) decides the link, not poll.day_id.
        await _notify_members(db, access, "poll_closed", day.id)
        new_pairs = await legs.new_pairs_to_route(db, trip_id, before)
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
