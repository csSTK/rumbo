"""transport_status is a server-written, pull-only synced table."""

import uuid
from datetime import UTC, date, datetime, timedelta

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking, TransportStatus
from tests.helpers.sync import _id, change, ids, invite, pull, push, seed

FETCHED = datetime(2027, 5, 1, 9, 0, tzinfo=UTC)


async def _status(db: AsyncSession, trip: str, **extra: object) -> TransportStatus:
    booking = Booking(trip_id=uuid.UUID(trip), type="train")
    db.add(booking)
    await db.flush()
    fields: dict[str, object] = {
        "booking_id": booking.id,
        "trip_id": uuid.UUID(trip),
        "service_date": date(2027, 5, 1),
        "status": "delayed",
        "delay_minutes": 12,
        "departure_platform": "7",
        "provider": "db",
        "fetched_at": FETCHED,
        "notified_status": "delayed",
        "notified_delay_minutes": 12,
        **extra,
    }
    row = TransportStatus(**fields)
    db.add(row)
    await db.commit()
    return row


async def test_pull_returns_status_of_own_trips_without_bookkeeping(  # type: ignore[no-untyped-def]
    make_actor, db_session: AsyncSession
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    sa, sb = await seed(a), await seed(b)
    mine = await _status(db_session, sa["trip"])
    await _status(db_session, sb["trip"])
    rows = (await pull(a))["transport_status"]
    assert ids(rows) == {str(mine.id)}
    row = rows[0]
    assert row["status"] == "delayed" and row["delay_minutes"] == 12
    assert row["booking_id"] == str(mine.booking_id) and row["departure_platform"] == "7"
    assert "notified_status" not in row and "notified_delay_minutes" not in row


async def test_incremental_pull_after_update(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    row = await _status(db_session, s["trip"])
    first = await pull(a)
    assert ids(first["transport_status"]) == {str(row.id)}
    row.status = "cancelled"
    row.updated_at = datetime.now(UTC) + timedelta(seconds=1)
    await db_session.commit()
    second = await pull(a, since=first["cursor"])
    assert [(r["status"], r["version"]) for r in second["transport_status"]] == [("cancelled", 2)]


async def test_removed_member_no_longer_sees_status(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    s = await seed(a)
    await invite(a, s["trip"], "b@example.com", "viewer")
    row = await _status(db_session, s["trip"])
    first = await pull(b)
    assert ids(first["transport_status"]) == {str(row.id)}
    b_id = next(
        m["user_id"]
        for m in (await a.get(f"/api/trips/{s['trip']}/members")).json()
        if m["email"] == "b@example.com"
    )
    assert (await a.delete(f"/api/trips/{s['trip']}/members/{b_id}")).status_code == 204
    assert (await pull(b))["transport_status"] == []
    assert (await pull(b, since=first["cursor"]))["transport_status"] == []


async def test_soft_deleted_status_comes_as_tombstone(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    row = await _status(db_session, s["trip"])
    first = await pull(a)
    row.deleted_at = datetime.now(UTC) + timedelta(seconds=1)
    row.updated_at = row.deleted_at
    await db_session.commit()
    second = await pull(a, since=first["cursor"])
    assert [r["deleted_at"] is not None for r in second["transport_status"]] == [True]


async def test_push_is_rejected_per_change(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    row = await _status(db_session, s["trip"])
    create = change(
        "transport_status",
        _id(),
        {"trip_id": s["trip"], "booking_id": str(row.booking_id), "status": "on_time"},
    )
    update = change("transport_status", str(row.id), {"status": "on_time"}, 1)
    delete = change("transport_status", str(row.id), {}, 1, deleted=True)
    r = await push(a, create, update, delete)
    assert r.status_code == 200, r.text
    results = r.json()["results"]
    assert [x["status"] for x in results] == ["rejected"] * 3, results
    assert {x["code"] for x in results} == {"read_only"}
    await db_session.refresh(row)
    assert row.status == "delayed" and row.deleted_at is None
