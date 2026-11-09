import uuid

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.polls.models import POLL_STATUSES, Poll, PollOption, PollVote
from rumbo.trips.models import Day, Place, Trip


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Portugal", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    return trip


async def _place(db: AsyncSession, name: str = "Cabo") -> Place:
    place = Place(name=name, location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon")
    db.add(place)
    await db.flush()
    return place


async def _poll(db: AsyncSession, trip: Trip, **kwargs: object) -> Poll:
    values: dict[str, object] = {"trip_id": trip.id, "question": "Where to sleep?"}
    values.update(kwargs)
    poll = Poll(**values)
    db.add(poll)
    await db.flush()
    return poll


async def _option(db: AsyncSession, poll: Poll, place: Place) -> PollOption:
    option = PollOption(poll_id=poll.id, place_id=place.id)
    db.add(option)
    await db.flush()
    return option


async def test_poll_defaults_to_open_and_unlinked_from_day(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    poll = await _poll(db_session, trip)
    assert poll.id is not None
    assert poll.status == "open"
    assert poll.day_id is None
    assert poll.created_by_user_id is None
    assert poll.created_at is not None and poll.updated_at is not None


async def test_status_accepts_open_and_closed_only(db_session: AsyncSession) -> None:
    assert POLL_STATUSES == ("open", "closed")
    trip = await _trip(db_session)
    for status in POLL_STATUSES:
        await _poll(db_session, trip, status=status)
    with pytest.raises(IntegrityError):
        await _poll(db_session, trip, status="archived")


async def test_option_place_must_exist(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    poll = await _poll(db_session, trip)
    db_session.add(PollOption(poll_id=poll.id, place_id=uuid.uuid4()))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_one_vote_per_user_per_poll(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    poll = await _poll(db_session, trip)
    first = await _option(db_session, poll, await _place(db_session, "Cabo"))
    second = await _option(db_session, poll, await _place(db_session, "Sintra"))
    db_session.add(PollVote(poll_id=poll.id, user_id=user.id, option_id=first.id))
    await db_session.flush()
    db_session.add(PollVote(poll_id=poll.id, user_id=user.id, option_id=second.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_vote_option_must_belong_to_the_same_poll(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    poll = await _poll(db_session, trip)
    other_poll = await _poll(db_session, trip, question="Where to eat?")
    foreign = await _option(db_session, other_poll, await _place(db_session))
    db_session.add(PollVote(poll_id=poll.id, user_id=user.id, option_id=foreign.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deleting_trip_removes_polls_options_and_votes(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    poll = await _poll(db_session, trip)
    option = await _option(db_session, poll, await _place(db_session))
    db_session.add(PollVote(poll_id=poll.id, user_id=user.id, option_id=option.id))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM trips WHERE id = :id"), {"id": trip.id})
    assert (await db_session.execute(select(Poll))).first() is None
    assert (await db_session.execute(select(PollOption))).first() is None
    assert (await db_session.execute(select(PollVote))).first() is None


async def test_deleting_day_keeps_poll_and_unlinks_it(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    poll = await _poll(db_session, trip, day_id=day.id)
    await db_session.execute(text("DELETE FROM days WHERE id = :id"), {"id": day.id})
    await db_session.refresh(poll)
    assert poll.day_id is None


async def test_deleting_creator_keeps_poll(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    poll = await _poll(db_session, trip, created_by_user_id=user.id)
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    await db_session.refresh(poll)
    assert poll.created_by_user_id is None


async def test_deleting_voter_removes_their_votes(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    poll = await _poll(db_session, trip)
    option = await _option(db_session, poll, await _place(db_session))
    db_session.add(PollVote(poll_id=poll.id, user_id=user.id, option_id=option.id))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    assert (await db_session.execute(select(PollVote))).first() is None
