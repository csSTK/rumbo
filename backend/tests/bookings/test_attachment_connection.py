"""The upload route holds no DB transaction (pooled connection) while the body streams in."""

import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import pytest
from sqlalchemy import delete, func, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.bookings import router
from rumbo.bookings.models import Booking
from rumbo.common.storage import FileStorage
from rumbo.trips.models import Trip, TripMember
from tests.bookings.conftest import PDF, new_booking, stored_files, with_storage
from tests.bookings.test_api import invite
from tests.bookings.test_attachment import setup, upload

ReadLimited = Callable[..., Awaitable[bytes]]


def spy_on_read(monkeypatch: pytest.MonkeyPatch, during: Callable[[], Awaitable[None]]) -> None:
    """Run `during()` at the moment the route reads the file body."""
    original: ReadLimited = router._read_limited  # noqa: SLF001

    async def wrapped(file: Any, limit: int) -> bytes:
        await during()
        return await original(file, limit)

    monkeypatch.setattr(router, "_read_limited", wrapped)


async def other_session_commit(db: AsyncSession, *statements: Any) -> None:
    """Commit statements through a separate session on the test connection's database, so the
    request session's cached rows are not synchronised (as another request would behave)."""
    sm = async_sessionmaker(bind=db.bind, expire_on_commit=False)  # same connection, own session
    async with sm() as other:
        for statement in statements:
            await other.execute(statement)
        await other.commit()


async def test_no_transaction_open_while_body_is_read(
    make_actor: Any, storage: FileStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    a, t, b = await setup(make_actor, storage)
    seen: list[bool] = []

    async def during() -> None:
        seen.append(a.db.in_transaction())

    spy_on_read(monkeypatch, during)
    r = await upload(a, t, b["id"], PDF, "application/pdf")
    assert r.status_code == 200, r.text
    assert seen == [False]


async def test_booking_deleted_while_streaming_is_404_and_stores_nothing(
    make_actor: Any, storage: FileStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    a, t, b = await setup(make_actor, storage)

    async def during() -> None:
        await other_session_commit(
            a.db,
            update(Booking).where(Booking.id == uuid.UUID(b["id"])).values(deleted_at=func.now()),
        )

    spy_on_read(monkeypatch, during)
    r = await upload(a, t, b["id"], PDF, "application/pdf")
    assert r.status_code == 404
    assert stored_files(storage) == []


async def _editor_trip(make_actor: Any, storage: FileStorage) -> tuple[Any, str, dict[str, Any]]:
    owner = await make_actor("o@example.com")
    t = (await owner.post("/api/trips", {"title": "P", "travel_style": "road_trip"})).json()["id"]
    b = await new_booking(owner, t)
    editor = await make_actor("e@example.com")
    await invite(owner, t, "e@example.com", "editor")
    with_storage(editor, storage)
    return editor, t, b


@pytest.mark.parametrize("change", ["downgrade", "removed", "trip_deleted"])
async def test_access_lost_while_streaming_is_refused_and_stores_nothing(
    make_actor: Any, storage: FileStorage, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    editor, t, b = await _editor_trip(make_actor, storage)
    trip_id = uuid.UUID(t)
    statements = {
        "downgrade": update(TripMember)
        .where(TripMember.trip_id == trip_id, TripMember.role == "editor")
        .values(role="viewer"),
        "removed": delete(TripMember).where(
            TripMember.trip_id == trip_id, TripMember.role == "editor"
        ),
        "trip_deleted": update(Trip).where(Trip.id == trip_id).values(deleted_at=func.now()),
    }

    async def during() -> None:
        await other_session_commit(editor.db, statements[change])

    spy_on_read(monkeypatch, during)
    r = await upload(editor, t, b["id"], PDF, "application/pdf")
    assert r.status_code == (403 if change == "downgrade" else 404), r.text
    assert stored_files(storage) == []
