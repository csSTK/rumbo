import asyncio
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.integrations.routing import RoutingNotConfiguredError
from rumbo.planner import apply, runs
from rumbo.planner.models import PlannerRun
from rumbo.trips.access import get_trip_access
from rumbo.trips.models import Day, Place, Trip, TripMember


class _NoRouting:
    async def route(self, *a, **k):  # type: ignore[no-untyped-def]
        raise RoutingNotConfiguredError("test")


@pytest.fixture
async def committed(database_url: str):  # type: ignore[no-untyped-def]
    engine = create_async_engine(database_url, poolclass=NullPool)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as db:
        user = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
        place = Place(name="P", location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon")
        trip = Trip(title="T", travel_style="road_trip")
        db.add_all([user, place, trip])
        await db.flush()
        db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
        run = PlannerRun(trip_id=trip.id, created_by_user_id=user.id, kind="draft", prompt="p")
        db.add(run)
        await db.commit()
        proposal = {
            "days": [
                {
                    "title": f"D{i}",
                    "notes": None,
                    "stops": [
                        {
                            "name": "x",
                            "place_id": str(place.id),
                            "unresolved": False,
                            "kind": "sight",
                            "duration_minutes": None,
                            "reason": "r",
                        }
                    ],
                }
                for i in range(2)
            ],
            "assumptions": [],
            "issues": [],
        }
        assert await runs.set_proposed(db, run.id, proposal, "m")
        ids = (user.id, trip.id, run.id, place.id)
    yield factory, ids
    async with factory() as db:
        await db.execute(delete(Trip).where(Trip.id == ids[1]))
        await db.execute(delete(Place).where(Place.id == ids[3]))
        await db.execute(delete(User).where(User.id == ids[0]))
        await db.commit()
    await engine.dispose()


async def _attempt(factory, ids, days):  # type: ignore[no-untyped-def]
    async with factory() as db:
        user = await db.get(User, ids[0])
        assert user is not None
        access = await get_trip_access(db, user, ids[1], "editor")
        try:
            await apply.apply_run(db, access, _NoRouting(), ids[2], days)  # type: ignore[arg-type]
        except HTTPException as exc:
            return exc.status_code
        return 200


async def test_concurrent_apply_all_exactly_one_wins(committed) -> None:  # type: ignore[no-untyped-def]
    factory, ids = committed
    results = await asyncio.gather(*(_attempt(factory, ids, None) for _ in range(4)))
    assert sorted(results) == [200, 409, 409, 409]
    async with factory() as db:
        n = len(list(await db.scalars(select(Day.id).where(Day.trip_id == ids[1]))))
    assert n == 2


async def test_concurrent_apply_same_day_exactly_one_wins(committed) -> None:  # type: ignore[no-untyped-def]
    factory, ids = committed
    results = await asyncio.gather(*(_attempt(factory, ids, [0]) for _ in range(3)))
    assert sorted(results) == [200, 409, 409]
    async with factory() as db:
        n = len(list(await db.scalars(select(Day.id).where(Day.trip_id == ids[1]))))
    assert n == 1


async def test_concurrent_apply_and_discard_one_wins(committed) -> None:  # type: ignore[no-untyped-def]
    factory, ids = committed

    async def discard() -> int:
        async with factory() as db:
            user = await db.get(User, ids[0])
            assert user is not None
            access = await get_trip_access(db, user, ids[1], "editor")
            try:
                await apply.discard_run(db, access, ids[2])
            except HTTPException as exc:
                return exc.status_code
            return 200

    results = await asyncio.gather(_attempt(factory, ids, None), discard())
    assert sorted(results) == [200, 409]
    async with factory() as db:
        n = len(list(await db.scalars(select(Day.id).where(Day.trip_id == ids[1]))))
        status = (await db.get(PlannerRun, ids[2])).status  # type: ignore[union-attr]
    assert (n, status) in ((2, "applied"), (0, "discarded"))
