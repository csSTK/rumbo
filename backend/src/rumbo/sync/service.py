"""Pull and push for offline sync.

Cursor: opaque string = UTC ISO 8601 (`...Z`), computed just before a pull's queries as
`least(clock, min(xact_start) of every other open transaction in this database)`, reading the
clock first and the transactions second.
Rows carry `updated_at` = `now()` = their transaction's start time, and a transaction can commit
long after it started (routing calls inside a write, big batches). A cursor at the plain clock
would then skip that row for good. Holding the cursor back to the oldest open transaction's start
guarantees that any row that is not committed yet has `updated_at >= cursor`, so the next pull
(`updated_at >= cursor - OVERLAP`, a small overlap for clock jitter) returns it. Rows may repeat;
clients apply rows idempotently by `(id, version)`. Cost: a transaction that stays open (idle in
transaction) pins the cursor, so pulls resend rows until it ends. `pg_stat_activity` only shows
other sessions of the same role (the app uses one): the protection only covers transactions
visible to the app's database role. This session's own transaction is
excluded. A sequence column would not help: sequence values are also handed out before commit.
The push response has no cursor: clients keep their last pull cursor, so changes of other users
are never skipped.

Push is per row, not all-or-nothing: each change is applied (and committed) on its own through
the existing services, in table order (trips, places, days, stops) so a batch may create a parent
and its children together. Results come back in request order.
"""

import uuid
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import ScalarResult, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.integrations.routing import Router
from rumbo.sync.schemas import (
    ChangeResult,
    Membership,
    SyncChange,
    SyncPullResponse,
    SyncPush,
    SyncPushResponse,
)
from rumbo.sync.tables import TABLES, Ctx, SyncRejected, SyncTable
from rumbo.trips.access import ROLE_RANK, get_trip_access
from rumbo.trips.models import Trip, TripMember

OVERLAP = timedelta(seconds=2)
# Keys of a client row that the server always owns.
SERVER_KEYS = frozenset({"id", "version", "created_at", "updated_at", "deleted_at"})
_CODES = {403: "forbidden", 404: "not_found", 409: "conflict", 422: "invalid"}
_MISSING = object()


def _format_cursor(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def parse_cursor(value: str) -> datetime:
    try:
        cursor = datetime.fromisoformat(value)
    except ValueError:
        raise HTTPException(422, "since: invalid cursor") from None
    if cursor.tzinfo is None:
        raise HTTPException(422, "since: invalid cursor")
    return cursor.astimezone(UTC)


async def pull(
    db: AsyncSession, user_id: uuid.UUID, since: datetime | None, full_trips: set[uuid.UUID]
) -> SyncPullResponse:
    # pg_stat_activity is cached per transaction; make sure this read is current.
    await db.execute(text("SELECT pg_stat_clear_snapshot()"))
    # Read the clock first, then the oldest other open transaction: a transaction that starts
    # in between has xact_start >= clock, so it is still covered by the cursor.
    clock = await db.scalar(text("SELECT clock_timestamp()"))
    oldest = await db.scalar(
        text(
            "SELECT min(xact_start) FROM pg_stat_activity WHERE datname = current_database()"
            " AND pid <> pg_backend_pid() AND xact_start IS NOT NULL"
        )
    )
    if clock is None:
        raise RuntimeError("no database clock")
    now = clock if oldest is None else min(clock, oldest)
    rows = await db.execute(
        select(TripMember.trip_id, TripMember.role)
        .join(Trip, Trip.id == TripMember.trip_id)
        .where(TripMember.user_id == user_id, Trip.deleted_at.is_(None))
        .order_by(TripMember.trip_id)
    )
    memberships = [Membership(trip_id=t, role=r) for t, r in rows.all()]
    full = full_trips & {m.trip_id for m in memberships}
    lo = None if since is None else since - OVERLAP
    tables: dict[str, list[Any]] = {}
    for name, table in TABLES.items():
        found: ScalarResult[Any] = await db.scalars(
            select(table.model)
            .where(table.changed(user_id, lo, full))
            .order_by(table.model.updated_at, table.model.id)
        )
        tables[name] = [table.to_row(r) for r in found]
    return SyncPullResponse(cursor=_format_cursor(now), memberships=memberships, **tables)


async def push(db: AsyncSession, user: User, routing: Router, body: SyncPush) -> SyncPushResponse:
    user_id = user.id
    order = list(TABLES)
    results: dict[int, ChangeResult] = {}
    counts: Counter[str] = Counter()
    indexed = sorted(enumerate(body.changes), key=lambda p: (order.index(p[1].table), p[0]))
    for index, change in indexed:
        # A rollback expires loaded objects, so re-read the user for every change.
        current = await db.get(User, user_id)
        if current is None:
            raise RuntimeError("user vanished during sync")
        ctx = Ctx(db=db, user=current, routing=routing, counts=counts)
        try:
            results[index] = await _apply(ctx, change)
            # End the transaction (also after no-ops) so none spans several changes or holds locks.
            await db.commit()
            db.expire_all()
        except (HTTPException, ValidationError) as error:
            await db.rollback()
            results[index] = _rejected(change, error)
        except IntegrityError:
            # Lost a race on a unique key (same id or position created concurrently).
            await db.rollback()
            results[index] = await _race_conflict(ctx, change)
    return SyncPushResponse(results=[results[i] for i in range(len(body.changes))])


async def _race_conflict(ctx: Ctx, change: SyncChange) -> ChangeResult:
    table = TABLES[change.table]
    row = await ctx.db.scalar(
        select(table.model)
        .where(table.model.id == change.id, table.visible(ctx.user.id))
        .execution_options(populate_existing=True)
    )
    return ChangeResult(
        table=change.table,
        id=change.id,
        status="conflict",
        row=None if row is None else table.to_row(row),
        code="conflict",
        message="Changed concurrently; pull and retry",
    )


def _rejected(change: SyncChange, error: HTTPException | ValidationError) -> ChangeResult:
    if isinstance(error, ValidationError):
        errors = error.errors()
        loc = ".".join(str(p) for p in errors[0]["loc"]) if errors else ""
        msg = errors[0]["msg"] if errors else "invalid"
        code, message = "invalid", f"{loc}: {msg}" if loc else msg
    else:
        code = getattr(error, "code", None) or _CODES.get(error.status_code, "error")
        message = str(error.detail)
    return ChangeResult(
        table=change.table, id=change.id, status="rejected", code=code, message=message
    )


async def _load(db: AsyncSession, table: SyncTable, id: uuid.UUID) -> Any:
    return await db.scalar(
        select(table.model).where(table.model.id == id).execution_options(populate_existing=True)
    )


def _result(table: SyncTable, row: Any, status: str) -> ChangeResult:
    return ChangeResult(
        table=table.name,
        id=row.id,
        status=status,
        row=table.to_row(row),
    )


def _json(table: SyncTable, row: Any) -> dict[str, Any]:
    return table.to_row(row).model_dump(mode="json")


async def _find(ctx: Ctx, table: SyncTable, id: uuid.UUID) -> Any:
    """The row if it exists and the user may see it (shared tables: any user)."""
    lookup = select(table.model).where(table.model.id == id)
    if not table.shared:
        lookup = lookup.where(table.visible(ctx.user.id))
    return await ctx.db.scalar(lookup.execution_options(populate_existing=True))


async def _apply(ctx: Ctx, change: SyncChange) -> ChangeResult:
    table = TABLES[change.table]
    db = ctx.db
    user_id = ctx.user.id
    updating = change.base_version is not None
    handler = table.delete if change.deleted else table.update if updating else table.create
    if handler is None:
        raise SyncRejected(403, "read_only", f"{table.name} cannot be changed by clients")
    if change.deleted and not updating:
        raise SyncRejected(422, "invalid", "A delete needs the base_version")
    data = {k: v for k, v in change.data.items() if k not in SERVER_KEYS | table.ignored}

    row = await _find(ctx, table, change.id)

    if row is None:
        if updating:
            raise SyncRejected(404, "not_found", f"{table.name} row not found")
        if await db.get(table.model, change.id) is not None:
            raise SyncRejected(409, "id_taken", "This id is already used")
        try:
            await handler(ctx, change.id, data)  # type: ignore[call-arg,arg-type]
        except HTTPException as error:
            if error.status_code != 409:
                raise
            # A concurrent create of the same id won the race: judge it like an existing row.
            await db.rollback()
            current_user = await db.get(User, user_id)
            if current_user is None:
                raise
            ctx.user = current_user
            row = await _find(ctx, table, change.id)
            if row is None:
                raise SyncRejected(409, "id_taken", "This id is already used") from None
        else:
            return _result(table, await _load(db, table, change.id), "applied")

    current = _json(table, row)
    if not updating:
        # Create of an id that exists: a retry of the same create is a no-op, else a conflict.
        if table.same is not None:
            same = table.same(row, current, data)
        else:
            same = all(current.get(k, _MISSING) == v for k, v in data.items() if k != "position")
        if same:
            return _result(table, row, "applied")
        if table.shared:
            raise SyncRejected(409, "id_taken", "This id is already used")
        return _result(table, row, "conflict")

    trip_id = await table.trip_id_of(ctx, row)  # type: ignore[misc]
    # Lock the trip (same lock the itinerary services take) and re-read the row under it, so
    # two concurrent pushes cannot both pass the version check.
    await db.execute(select(Trip.id).where(Trip.id == trip_id).with_for_update())
    row = await _load(db, table, change.id)
    if row is None:
        raise SyncRejected(404, "not_found", f"{table.name} row not found")
    current = _json(table, row)
    membership = await db.get(TripMember, (trip_id, ctx.user.id))
    if membership is None:
        raise SyncRejected(404, "not_found", f"{table.name} row not found")
    needed = table.delete_role if change.deleted else "editor"
    if ROLE_RANK[membership.role] < ROLE_RANK[needed]:
        raise SyncRejected(403, "forbidden", "Not allowed for your role")

    if change.deleted:
        if row.deleted_at is not None:
            return _result(table, row, "applied")  # already deleted: idempotent
        if row.version != change.base_version:
            return _result(table, row, "conflict")
        access = await get_trip_access(db, ctx.user, trip_id, needed)
        await handler(ctx, row, access)  # type: ignore[call-arg,arg-type]
        return _result(table, await _load(db, table, change.id), "applied")

    if row.deleted_at is not None or row.version != change.base_version:
        return _result(table, row, "conflict")
    differing = {k: v for k, v in data.items() if current.get(k, _MISSING) != v}
    if not differing:
        return _result(table, row, "applied")  # nothing to write: no version bump
    access = await get_trip_access(db, ctx.user, trip_id, "editor")
    await handler(ctx, row, access, differing)  # type: ignore[call-arg,arg-type]
    return _result(table, await _load(db, table, change.id), "applied")
