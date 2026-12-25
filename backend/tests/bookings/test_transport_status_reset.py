"""A booking edit that changes the train drops its live status, and the drop reaches clients over
sync as a tombstone (rumbo-vsk.23)."""

import uuid
from datetime import UTC, date, datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import TransportStatus
from tests.bookings.conftest import new_booking, new_trip
from tests.helpers.sync import pull, txn_since

DEP = "2027-05-01T10:00:00+00:00"


async def _train(actor, db: AsyncSession) -> tuple[str, dict, TransportStatus]:  # type: ignore[no-untyped-def,type-arg]
    trip = await new_trip(actor)
    booking = await new_booking(
        actor, trip, starts_at=DEP, ends_at="2027-05-01T12:00:00+00:00",
        details={"train_number": "ICE 578"},
    )  # fmt: skip
    row = TransportStatus(
        booking_id=uuid.UUID(booking["id"]),
        trip_id=uuid.UUID(trip),
        service_date=date(2027, 5, 1),
        status="arrived",
        provider="db",
        fetched_at=datetime(2027, 5, 1, 12, 0, tzinfo=UTC),
    )
    db.add(row)
    await db.commit()
    return trip, booking, row


async def _live(db: AsyncSession, row: TransportStatus) -> TransportStatus:
    await db.refresh(row)
    return row


async def test_changing_the_time_sends_a_tombstone_over_sync(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip, booking, row = await _train(a, db_session)
    since = await txn_since(db_session)
    r = await a.patch(
        f"/api/trips/{trip}/bookings/{booking['id']}",
        {"starts_at": "2027-05-02T10:00:00+00:00", "ends_at": "2027-05-02T12:00:00+00:00"},
    )
    assert r.status_code == 200, r.text
    rows = (await pull(a, since=since))["transport_status"]
    assert [(x["id"], x["deleted_at"] is not None) for x in rows] == [(str(row.id), True)]
    await db_session.refresh(row)
    assert row.version == 2


async def test_changing_the_train_number_resets_the_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip, booking, row = await _train(a, db_session)
    r = await a.patch(
        f"/api/trips/{trip}/bookings/{booking['id']}", {"details": {"train_number": "ICE 580"}}
    )
    assert r.status_code == 200, r.text
    assert (await _live(db_session, row)).deleted_at is not None


async def test_editing_price_and_notes_keeps_the_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip, booking, row = await _train(a, db_session)
    r = await a.patch(
        f"/api/trips/{trip}/bookings/{booking['id']}",
        {"provider": "DB", "price_minor": 1900, "currency": "EUR"},
    )
    assert r.status_code == 200, r.text
    kept = await _live(db_session, row)
    assert kept.deleted_at is None and kept.version == 1
    rows = (await db_session.scalars(select(TransportStatus))).all()
    assert len(rows) == 1
