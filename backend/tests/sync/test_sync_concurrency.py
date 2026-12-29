"""Tests that need real concurrent transactions, so they use their own committed connections."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Any

import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.budget.models import Expense
from rumbo.sync import service
from rumbo.sync.schemas import SyncChange, SyncPush
from rumbo.sync.tables import new_place_quota
from rumbo.trips.models import Day, Place, Stop, Trip, TripMember
from tests.helpers.routing import FakeRouter


@pytest.fixture
async def committed(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID, uuid.UUID]]:
    """A committed user with a trip they own; removed again afterwards."""
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    user_id, trip_id = uuid.uuid4(), uuid.uuid4()
    async with maker() as s:
        s.add(User(id=user_id, email=f"{user_id}@example.com"))
        await s.flush()
        s.add(Trip(id=trip_id, title="Start", travel_style="road_trip"))
        await s.flush()
        s.add(TripMember(trip_id=trip_id, user_id=user_id, role="owner"))
        await s.commit()
    try:
        yield maker, user_id, trip_id
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.id == user_id))
            await s.commit()
        await engine.dispose()


async def test_concurrent_stale_push_gets_a_conflict_not_a_lost_update(committed: Any) -> None:
    maker, user_id, trip_id = committed
    async with maker() as holder, maker() as pusher:
        # Another writer is mid-update of the trip: it holds the trip row lock.
        await holder.execute(select(Trip.id).where(Trip.id == trip_id).with_for_update())
        user = await pusher.get(User, user_id)
        assert user is not None
        change = SyncChange(table="trips", id=trip_id, base_version=1, data={"title": "Mine"})
        task = asyncio.create_task(
            service.push(pusher, user, FakeRouter(), SyncPush(changes=[change]), new_place_quota())
        )
        await asyncio.sleep(0.5)
        # The push must wait for the lock and re-check the version afterwards.
        assert not task.done()
        await holder.execute(
            text("UPDATE trips SET title = 'Theirs', version = 2 WHERE id = :id"), {"id": trip_id}
        )
        await holder.commit()
        response = await asyncio.wait_for(task, 10)
    assert response.results[0].status == "conflict"
    async with maker() as s:
        trip = await s.get(Trip, trip_id)
        assert trip is not None and trip.title == "Theirs" and trip.version == 2


async def test_row_from_a_long_open_transaction_is_returned_by_the_next_pull(
    committed: Any, db_session: AsyncSession
) -> None:
    maker, user_id, trip_id = committed
    first = await service.pull(db_session, user_id, None, set())
    assert [t.id for t in first.trips] == [trip_id]
    async with maker() as writer:
        started = await writer.scalar(text("SELECT now()"))
        await writer.execute(
            text("UPDATE trips SET title = 'Late', version = 2, updated_at = now() WHERE id = :id"),
            {"id": trip_id},
        )
        # The writer stays open across a pull, which cannot see its row yet.
        await asyncio.sleep(2.5)
        during = await service.pull(db_session, user_id, service.parse_cursor(first.cursor), set())
        assert during.trips == [] or during.trips[0].title == "Start"
        # The cursor must not move past the open transaction's start.
        assert service.parse_cursor(during.cursor) <= started
        await writer.commit()
    after = await service.pull(db_session, user_id, service.parse_cursor(during.cursor), set())
    assert [t.title for t in after.trips] == ["Late"]
    assert isinstance(started, datetime)


async def test_concurrent_identical_creates_both_end_up_applied(committed: Any) -> None:
    maker, user_id, _ = committed
    new_id = uuid.uuid4()
    change = SyncChange(
        table="trips", id=new_id, data={"title": "Same", "travel_style": "road_trip"}
    )

    async def run() -> Any:
        async with maker() as s:
            user = await s.get(User, user_id)
            assert user is not None
            return await service.push(
                s, user, FakeRouter(), SyncPush(changes=[change]), new_place_quota()
            )

    try:
        first, second = await asyncio.gather(run(), run())
        for response in (first, second):
            result = response.results[0]
            assert result.status == "applied", result
            assert result.row is not None and result.row.version == 1
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == new_id))
            await s.commit()


async def test_create_whose_row_commits_between_lookup_and_insert_check_is_applied(
    committed: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Deterministic interleaving: the same user's identical create commits right after this
    push's visibility lookup found nothing, so the row is then visible to the user."""
    maker, user_id, _ = committed
    new_id = uuid.uuid4()
    data = {"title": "Same", "travel_style": "road_trip"}
    change = SyncChange(table="trips", id=new_id, data=data)
    real_find = service._find
    raced = False

    async def find_then_lose_race(ctx: Any, table: Any, id: uuid.UUID) -> Any:
        nonlocal raced
        found = await real_find(ctx, table, id)
        if not raced and id == new_id:
            raced = True
            async with maker() as other:
                user = await other.get(User, user_id)
                assert user is not None
                winner = await service.push(
                    other, user, FakeRouter(), SyncPush(changes=[change]), new_place_quota()
                )
                assert winner.results[0].status == "applied"
        return found

    monkeypatch.setattr(service, "_find", find_then_lose_race)
    try:
        async with maker() as s:
            user = await s.get(User, user_id)
            assert user is not None
            response = await service.push(
                s, user, FakeRouter(), SyncPush(changes=[change]), new_place_quota()
            )
        result = response.results[0]
        assert raced
        assert result.status == "applied", result
        assert result.row is not None and result.row.version == 1
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == new_id))
            await s.commit()


async def test_concurrent_stop_creates_keep_positions_contiguous(committed: Any) -> None:
    maker, user_id, trip_id = committed
    day_id, place_id = uuid.uuid4(), uuid.uuid4()
    async with maker() as s:
        s.add(
            Place(
                id=place_id,
                name="P",
                location=(-9.5, 38.78),
                country_code="PT",
                timezone="Europe/Lisbon",
            )
        )
        s.add(Day(id=day_id, trip_id=trip_id, position=0))
        await s.commit()

    def stop(i: int) -> SyncChange:
        return SyncChange(
            table="stops",
            id=uuid.uuid4(),
            data={"day_id": str(day_id), "place_id": str(place_id), "position": 0},
        )

    async def run(i: int) -> Any:
        async with maker() as s:
            user = await s.get(User, user_id)
            assert user is not None
            return await service.push(
                s, user, FakeRouter(), SyncPush(changes=[stop(i)]), new_place_quota()
            )

    try:
        responses = await asyncio.gather(*(run(i) for i in range(4)))
        assert [r.results[0].status for r in responses] == ["applied"] * 4
        async with maker() as s:
            rows = await s.scalars(
                select(Stop).where(Stop.day_id == day_id, Stop.deleted_at.is_(None))
            )
            assert sorted(r.position for r in rows) == [0, 1, 2, 3]
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(Place).where(Place.id == place_id))
            await s.commit()


async def test_pull_warns_when_another_database_role_has_sessions_it_cannot_see(
    database_url: str, caplog: pytest.LogCaptureFixture
) -> None:
    """The cursor only sees transactions of its own role; sessions of other roles are reported."""
    from sqlalchemy.engine import make_url

    admin = create_async_engine(database_url, poolclass=NullPool)
    async with admin.begin() as c:
        await c.execute(text("DROP ROLE IF EXISTS sync_app"))
        await c.execute(text("DROP ROLE IF EXISTS sync_other"))
        await c.execute(text("CREATE ROLE sync_app LOGIN PASSWORD 'x'"))
        await c.execute(text("CREATE ROLE sync_other LOGIN PASSWORD 'x'"))
        await c.execute(text("GRANT ALL ON ALL TABLES IN SCHEMA public TO sync_app"))
    app_engine = create_async_engine(
        make_url(database_url).set(username="sync_app", password="x"),  # noqa: S106
        poolclass=NullPool,
    )
    other_engine = create_async_engine(
        make_url(database_url).set(username="sync_other", password="x"),  # noqa: S106
        poolclass=NullPool,
    )
    try:
        service._next_foreign_role_check = 0.0
        async with app_engine.connect() as app_conn:
            db = AsyncSession(bind=app_conn)
            with caplog.at_level("WARNING", logger="rumbo.sync.service"):
                await service.pull(db, uuid.uuid4(), None, set())
                assert "other database role" not in caplog.text
                async with other_engine.connect() as other:
                    await other.execute(text("SELECT 1"))
                    service._next_foreign_role_check = 0.0
                    await service.pull(db, uuid.uuid4(), None, set())
                    assert "other database role" in caplog.text
            await db.close()
    finally:
        await app_engine.dispose()
        await other_engine.dispose()
        async with admin.begin() as c:
            await c.execute(text("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM sync_app"))
            await c.execute(text("DROP ROLE sync_app"))
            await c.execute(text("DROP ROLE sync_other"))
        await admin.dispose()


async def test_share_only_change_from_a_long_open_transaction_is_returned_by_the_next_pull(
    committed: Any, db_session: AsyncSession
) -> None:
    """Regression for rumbo-11y.105: an expense row's updated_at is `now()` = its transaction's
    start. A share-only change whose transaction began more than OVERLAP before the pull cursor
    was taken must still be returned: the cursor is pinned to the open transaction's start."""
    maker, user_id, trip_id = committed
    other = uuid.uuid4()
    expense_id = uuid.uuid4()
    async with maker() as s:
        s.add(User(id=other, email=f"{other}@example.com"))
        await s.flush()
        s.add(TripMember(trip_id=trip_id, user_id=other, role="editor"))
        await s.commit()
    try:
        base: dict[str, Any] = {
            "trip_id": str(trip_id),
            "paid_by_user_id": str(user_id),
            "category": "food",
            "amount_minor": 1000,
            "currency": "EUR",
            "spent_on": "2027-05-01",
            "split_method": "shares",
        }

        def push_of(weights: tuple[int, int], version: int | None) -> SyncPush:
            shares = [
                {"user_id": str(user_id), "weight": weights[0]},
                {"user_id": str(other), "weight": weights[1]},
            ]
            return SyncPush(
                changes=[
                    SyncChange(
                        table="expenses",
                        id=expense_id,
                        base_version=version,
                        data={**base, "shares": shares},
                    )
                ]
            )

        async with maker() as creator:
            user = await creator.get(User, user_id)
            assert user is not None
            created = await service.push(
                creator, user, FakeRouter(), push_of((1, 1), None), new_place_quota()
            )
        assert created.results[0].status == "applied", created.results[0]

        async with maker() as writer:
            user = await writer.get(User, user_id)  # opens the writer's transaction
            assert user is not None
            started = await writer.scalar(text("SELECT now()"))
            await asyncio.sleep(2.5)  # longer than OVERLAP, so an unpinned cursor would miss it
            first = await service.pull(db_session, user_id, None, set())
            cursor = service.parse_cursor(first.cursor)
            assert cursor <= started, "cursor must be pinned to the open transaction's start"
            changed = await service.push(
                writer, user, FakeRouter(), push_of((1, 2), 1), new_place_quota()
            )
            assert changed.results[0].status == "applied", changed.results[0]
            assert changed.results[0].row.version == 2  # type: ignore[union-attr]
        again = await service.pull(db_session, user_id, cursor, set())
        assert [e.id for e in again.expenses] == [expense_id]
        assert sorted(s.weight for s in again.expenses[0].shares) == [1, 2]
    finally:
        async with maker() as s:
            await s.execute(delete(Expense).where(Expense.id == expense_id))
            await s.execute(delete(TripMember).where(TripMember.user_id == other))
            await s.execute(delete(User).where(User.id == other))
            await s.commit()


async def test_foreign_edit_between_two_changes_of_one_push_is_not_taken_for_our_own_bump(
    committed: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The first change (a stop delete) renumbers the later stops, which the push may absorb for
    its own later changes. A member's edit of such a stop that lands between the two changes is
    not ours: the second change still conflicts and the edit survives."""
    maker, user_id, trip_id = committed
    place, day = uuid.uuid4(), uuid.uuid4()
    stops = [uuid.uuid4() for _ in range(3)]

    async def push(*changes: SyncChange) -> Any:
        async with maker() as s:
            user = await s.get(User, user_id)
            assert user is not None
            return await service.push(
                s, user, FakeRouter(), SyncPush(changes=list(changes)), new_place_quota()
            )

    seeded = await push(
        SyncChange(
            table="places",
            id=place,
            data={
                "name": "Cabo",
                "longitude": -9.5,
                "latitude": 38.78,
                "country_code": "PT",
                "timezone": "Europe/Lisbon",
            },
        ),
        SyncChange(table="days", id=day, data={"trip_id": str(trip_id)}),
        *(
            SyncChange(
                table="stops",
                id=s,
                data={"day_id": str(day), "place_id": str(place), "kind": "sight", "position": i},
            )
            for i, s in enumerate(stops)
        ),
    )
    assert {r.status for r in seeded.results} == {"applied"}

    real_apply = service._apply
    calls = 0

    async def apply_then_foreign_edit(ctx: Any, change: SyncChange) -> Any:
        nonlocal calls
        result = await real_apply(ctx, change)
        calls += 1
        if calls == 1:
            await ctx.db.commit()
            async with maker() as other:
                await other.execute(
                    text("UPDATE stops SET notes = 'theirs', version = version + 1 WHERE id = :id"),
                    {"id": stops[2]},
                )
                await other.commit()
        return result

    monkeypatch.setattr(service, "_apply", apply_then_foreign_edit)
    response = await push(
        SyncChange(table="stops", id=stops[0], base_version=1, deleted=True),
        SyncChange(table="stops", id=stops[2], base_version=1, data={"notes": "mine"}),
    )
    assert [r.status for r in response.results] == ["applied", "conflict"]
    async with maker() as s:
        stop = await s.get(Stop, stops[2])
        assert stop is not None and stop.notes == "theirs"
