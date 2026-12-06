"""Itinerary services in transaction-owned mode (`commit=False`): no commit, no routing."""

import uuid

import pytest
from sqlalchemy import select
from sqlalchemy.exc import SAWarning
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips import itinerary_service
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import DayCreate, DayUpdate, StopCreate, StopUpdate
from rumbo.trips.models import Day, Stop, Trip
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _place, _trip


async def _access(actor, db: AsyncSession, trip: str) -> TripAccess:  # type: ignore[no-untyped-def]
    row = await db.get(Trip, uuid.UUID(trip))
    assert row is not None
    user = await db.scalar(select(User).where(User.email == actor.email))
    assert user is not None
    return TripAccess(trip=row, user=user, role="owner")


def _count_commits(db: AsyncSession, monkeypatch: pytest.MonkeyPatch) -> list[int]:
    commits: list[int] = []
    original = db.commit

    async def spy() -> None:
        commits.append(1)
        await original()

    monkeypatch.setattr(db, "commit", spy)
    return commits


async def test_commit_false_does_not_commit_or_route(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    actor = await make_actor("a@example.com")
    router = FakeRouter()
    _use(actor, router)
    trip = await _trip(actor)
    day = await _day(actor, trip)
    p1, p2 = await _place(db_session, "A"), await _place(db_session, "B")
    access = await _access(actor, db_session, trip)
    commits = _count_commits(db_session, monkeypatch)

    s1 = await itinerary_service.create_stop(
        db_session, access, None, uuid.UUID(day["id"]), StopCreate(place_id=uuid.UUID(p1)),
        commit=False,
    )  # fmt: skip
    s2 = await itinerary_service.create_stop(
        db_session, access, None, uuid.UUID(day["id"]), StopCreate(place_id=uuid.UUID(p2)),
        commit=False,
    )  # fmt: skip
    await itinerary_service.update_stop(
        db_session, access, None, s2.id, StopUpdate(position=0), commit=False
    )
    await itinerary_service.update_day(
        db_session, access, None, uuid.UUID(day["id"]), DayUpdate(title="x"), commit=False
    )
    await itinerary_service.delete_stop(db_session, access, None, s1.id, commit=False)
    new_day = await itinerary_service.create_day(
        db_session, access, None, DayCreate(title="y"), commit=False
    )
    await itinerary_service.delete_day(db_session, access, None, new_day.id, commit=False)

    assert commits == []
    assert router.calls == []
    assert await db_session.scalar(select(Stop).where(Stop.id == s2.id)) is not None


async def test_default_mode_still_commits(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    actor = await make_actor("b@example.com")
    _use(actor, FakeRouter())
    trip = await _trip(actor)
    access = await _access(actor, db_session, trip)
    commits = _count_commits(db_session, monkeypatch)
    await itinerary_service.create_day(db_session, access, FakeRouter(), DayCreate(title="d"))
    assert commits == [1]
    assert await db_session.scalar(select(Day).where(Day.title == "d")) is not None


def _hide_existing_id(db: AsyncSession, monkeypatch: pytest.MonkeyPatch, model: type) -> None:
    """Make the pre-check miss an existing id, as a concurrent insert would."""
    original = db.get

    async def get(entity, ident, *args, **kwargs):  # type: ignore[no-untyped-def]
        if entity is model:
            return None
        return await original(entity, ident, *args, **kwargs)

    monkeypatch.setattr(db, "get", get)


async def test_create_day_id_collision_keeps_earlier_uncommitted_work(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    actor = await make_actor("c@example.com")
    trip = await _trip(actor)
    existing = await _day(actor, trip)
    access = await _access(actor, db_session, trip)
    earlier = await itinerary_service.create_day(
        db_session, access, None, DayCreate(title="earlier"), commit=False
    )
    _hide_existing_id(db_session, monkeypatch, Day)
    # The collision is the scenario: SQLAlchemy warns about the duplicate identity key
    # before the insert fails, and the service turns the failure into a 409.
    with pytest.warns(SAWarning, match="conflicts with persistent instance"):
        with pytest.raises(Exception) as err:
            await itinerary_service.create_day(
                db_session, access, None,
                DayCreate(id=uuid.UUID(existing["id"]), title="dup"), commit=False,
            )  # fmt: skip
    assert getattr(err.value, "status_code", None) == 409
    monkeypatch.undo()
    assert await db_session.scalar(select(Day).where(Day.id == earlier.id)) is not None


async def test_create_stop_id_collision_keeps_earlier_uncommitted_work(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    actor = await make_actor("d@example.com")
    trip = await _trip(actor)
    day = await _day(actor, trip)
    p1, p2 = await _place(db_session, "A"), await _place(db_session, "B")
    access = await _access(actor, db_session, trip)
    first = await itinerary_service.create_stop(
        db_session, access, None, uuid.UUID(day["id"]), StopCreate(place_id=uuid.UUID(p1)),
        commit=False,
    )  # fmt: skip
    _hide_existing_id(db_session, monkeypatch, Stop)
    # Same scenario as the day test: the duplicate identity key warns, then the 409 follows.
    with pytest.warns(SAWarning, match="conflicts with persistent instance"):
        with pytest.raises(Exception) as err:
            await itinerary_service.create_stop(
                db_session, access, None, uuid.UUID(day["id"]),
                StopCreate(id=first.id, place_id=uuid.UUID(p2)), commit=False,
            )  # fmt: skip
    assert getattr(err.value, "status_code", None) == 409
    monkeypatch.undo()
    assert await db_session.scalar(select(Stop).where(Stop.id == first.id)) is not None
    assert await db_session.scalar(select(Day).where(Day.id == uuid.UUID(day["id"]))) is not None
