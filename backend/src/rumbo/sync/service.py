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
other sessions of the same role: the protection only covers transactions visible to the
app's database role. Convention, documented and checked at runtime (a warning, not hard
enforcement): every writer (API, worker, scripts) must connect as that one role.
Migrations are fine (no concurrent writes while they run). `pull` checks for sessions of other
roles in this database (they show up in pg_stat_activity with every column but the pid NULL)
and logs a warning (at most every 10 minutes), so a
violation is visible instead of silently falling back to the overlap. This session's own
transaction is excluded. A sequence column would not help: sequence values are also handed out
before commit.
Pagination: a pull returns at most `limit` rows in total, merged over all tables in
`(updated_at, id)` order. `next_page` (`<updated_at>|<id>` of the last row sent) goes back as
`after`, together with the same `since` and `full_trips`: the page filter is an extra keyset
condition on top of the usual one, so each page continues exactly where the last one ended, also
for rows included for another reason than their own `updated_at` (full trips, newly referenced
places). Clients keep the cursor of the FIRST page: later pages may carry a newer one, but rows
committed meanwhile with an older `updated_at` would be skipped by it.
The push response has no cursor: clients keep their last pull cursor, so changes of other users
are never skipped.

Push is per row, not all-or-nothing: each change is applied (and committed) on its own through
the existing services, in table order (trips, places, days, stops) so a batch may create a parent
and its children together. Results come back in request order.
"""

import logging
import time
import uuid
from collections import Counter
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import ScalarResult, select, text, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.integrations.routing import Router
from rumbo.notes.service import NoteExists
from rumbo.sync.schemas import (
    Bump,
    ChangeResult,
    Membership,
    SyncChange,
    SyncPullResponse,
    SyncPush,
    SyncPushResponse,
    UndoDelete,
)
from rumbo.sync.tables import (
    PULL_OVERLAP,
    TABLES,
    Ctx,
    SyncRejected,
    SyncTable,
    without_dead_links,
)
from rumbo.trips import itinerary_service as itinerary
from rumbo.trips import legs
from rumbo.trips.access import ROLE_RANK, TripAccess, get_trip_access
from rumbo.trips.itinerary_schemas import StopUpdate
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, Stop, Trip, TripMember

logger = logging.getLogger(__name__)
OVERLAP = PULL_OVERLAP
_next_foreign_role_check = 0.0
FOREIGN_ROLE_CHECK_INTERVAL = 600.0
DEFAULT_PAGE_SIZE = 500
MAX_PAGE_SIZE = 1000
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


def _format_page(updated_at: datetime, id: uuid.UUID) -> str:
    return f"{updated_at.astimezone(UTC).isoformat()}|{id}"


def parse_page(value: str) -> tuple[datetime, uuid.UUID]:
    try:
        stamp, raw_id = value.split("|", 1)
        updated_at = datetime.fromisoformat(stamp)
        row_id = uuid.UUID(raw_id)
    except ValueError:
        raise HTTPException(422, "after: invalid page token") from None
    if updated_at.tzinfo is None:
        raise HTTPException(422, "after: invalid page token")
    return updated_at.astimezone(UTC), row_id


async def _warn_on_foreign_roles(db: AsyncSession) -> None:
    """Log if other database roles have sessions whose transactions the cursor cannot see.

    Checked at most every FOREIGN_ROLE_CHECK_INTERVAL seconds per process, and warns once per
    detection window. backend_type is hidden for other roles (verified), so background and
    replication processes are excluded through their missing or superuser/replication role.
    """
    global _next_foreign_role_check
    now = time.monotonic()
    if now < _next_foreign_role_check:
        return
    _next_foreign_role_check = now + FOREIGN_ROLE_CHECK_INTERVAL
    hidden = await db.scalar(
        text(
            "SELECT count(*) FROM pg_stat_activity a WHERE a.datname = current_database()"
            " AND a.pid <> pg_backend_pid() AND a.state IS NULL AND a.usename IS NOT NULL"
            " AND NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = a.usename"
            " AND (r.rolsuper OR r.rolreplication))"
        )
    )
    if hidden:
        logger.warning(
            "sync cursor: %s session(s) of another database role are open; their long "
            "transactions are invisible to the pull cursor. All writers should use the app role.",
            hidden,
        )


async def pull(
    db: AsyncSession,
    user_id: uuid.UUID,
    since: datetime | None,
    full_trips: set[uuid.UUID],
    after: tuple[datetime, uuid.UUID] | None = None,
    limit: int = DEFAULT_PAGE_SIZE,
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
    await _warn_on_foreign_roles(db)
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
    # Up to limit + 1 rows per table; the merged first `limit` are the page.
    candidates: list[tuple[datetime, uuid.UUID, str, Any]] = []
    for name, table in TABLES.items():
        query = select(table.model).where(table.changed(user_id, lo, full))
        if after is not None:
            query = query.where(tuple_(table.model.updated_at, table.model.id) > tuple_(*after))
        found: ScalarResult[Any] = await db.scalars(
            query.order_by(table.model.updated_at, table.model.id).limit(limit + 1)
        )
        candidates.extend((r.updated_at, r.id, name, r) for r in found)
    candidates.sort(key=lambda c: (c[0], c[1]))
    page = candidates[:limit]
    has_more = len(candidates) > limit
    tables: dict[str, list[Any]] = {name: [] for name in TABLES}
    for _, _, name, row in page:
        table = TABLES[name]
        tables[name].append(
            table.to_row(row) if table.render is None else table.render(row, user_id)
        )
    next_page = _format_page(page[-1][0], page[-1][1]) if has_more else None
    return SyncPullResponse(
        cursor=_format_cursor(now),
        memberships=memberships,
        has_more=has_more,
        next_page=next_page,
        **tables,
    )


async def push(
    db: AsyncSession,
    user: User,
    routing: Router,
    body: SyncPush,
    place_quota: RateLimiter,
) -> SyncPushResponse:
    """`place_quota` is the app's limiter (the router passes `app.state.place_quota`)."""
    user_id = user.id
    order = list(TABLES)
    results: dict[int, ChangeResult] = {}
    counts: Counter[str] = Counter()
    start_versions: dict[str, int] = {}
    expected_versions: dict[str, int] = {}
    bumps: list[Bump] = []
    # Table order. A stay delete goes before the other stay changes (they renumber it and it would
    # conflict), but after the days when the push deletes days of that stay: deleting the stay
    # first detaches them and those deletes would conflict.
    gone_days = [c.id for c in body.changes if c.table == "days" and c.deleted]
    emptied = set(await db.scalars(select(Day.stay_id).where(Day.id.in_(gone_days))))

    def rank(change: SyncChange) -> tuple[float, bool]:
        if change.table != "stays" or not change.deleted:
            return order.index(change.table), True
        if change.id in emptied:
            return order.index("days") + 0.5, True
        return order.index("stays"), False

    indexed = sorted(enumerate(body.changes), key=lambda p: (rank(p[1]), p[0]))
    await _apply_undos(
        Ctx(db=db, user=user, routing=routing, counts=counts, place_quota=place_quota),
        body.changes,
        results,
    )
    await _read_versions(db, _pending_keys(body.changes, results), start_versions)
    await db.rollback()  # no transaction stays open into the first change
    expected_versions.update(start_versions)
    for index, change in indexed:
        if index in results:
            continue
        # A rollback expires loaded objects, so re-read the user for every change.
        current = await db.get(User, user_id)
        if current is None:
            raise RuntimeError("user vanished during sync")
        ctx = Ctx(
            db=db,
            user=current,
            routing=routing,
            counts=counts,
            place_quota=place_quota,
            start_versions=start_versions,
            expected_versions=expected_versions,
            bumps=bumps,
        )
        kept_bumps, kept_expected = len(bumps), dict(expected_versions)
        try:
            results[index] = await _apply(ctx, change)
            # End the transaction (also after no-ops) so none spans several changes or holds locks.
            await db.commit()
            db.expire_all()
        except (HTTPException, ValidationError) as error:
            await db.rollback()
            _forget(bumps, expected_versions, kept_bumps, kept_expected)
            results[index] = _rejected(change, error)
        except IntegrityError:
            # Lost a race on a unique key (same id or position created concurrently).
            await db.rollback()
            _forget(bumps, expected_versions, kept_bumps, kept_expected)
            results[index] = await _race_conflict(ctx, change)
    return SyncPushResponse(results=[results[i] for i in range(len(body.changes))], bumped=bumps)


def _forget(
    bumps: list[Bump], expected: dict[str, int], kept_bumps: int, kept_expected: dict[str, int]
) -> None:
    """A rolled back change moved nothing."""
    del bumps[kept_bumps:]
    expected.clear()
    expected.update(kept_expected)


def _key(change: SyncChange) -> str:
    return f"{change.table}:{change.id}"


async def _read_versions(db: AsyncSession, keys: set[str], into: dict[str, int]) -> None:
    """The current version of each `table:id` key, into `into`."""
    wanted: dict[str, set[uuid.UUID]] = {}
    for key in keys:
        name, _, raw = key.partition(":")
        wanted.setdefault(name, set()).add(uuid.UUID(raw))
    for name, row_ids in wanted.items():
        model = TABLES[name].model
        found = await db.execute(select(model.id, model.version).where(model.id.in_(row_ids)))
        for row_id, version in found.all():
            into[f"{name}:{row_id}"] = version


def _pending_keys(changes: list[SyncChange], results: dict[int, ChangeResult]) -> set[str]:
    """The rows a pending update or delete of this push is based on."""
    return {
        _key(c) for i, c in enumerate(changes) if c.base_version is not None and i not in results
    }


# Tables whose rows a change of the key's table can renumber, detach or resize.
_SIBLINGS = {"stays": ("days",), "days": ("stays",)}


async def _trip_versions(ctx: Ctx, table_name: str, trip_id: uuid.UUID) -> dict[str, int]:
    """`table:id` -> version of the change's table and the ones it moves along, for the trip."""
    found: dict[str, int] = {}
    for name in (table_name, *_SIBLINGS.get(table_name, ())):
        table = TABLES[name]
        rows = await ctx.db.execute(
            select(table.model.id, table.model.version).where(
                table.changed(ctx.user.id, None, {trip_id})
            )
        )
        for row_id, version in rows.all():
            found[f"{name}:{row_id}"] = version
    return found


async def _create_scope(ctx: Ctx, change: SyncChange, data: dict[str, Any]) -> uuid.UUID | None:
    """The trip of a create that renumbers its siblings (a stop, day or stay inserted at a
    position), locked for this change, when the caller is a member (else the handler refuses it)."""
    if change.table not in ("stops", "days", "stays"):
        return None
    try:
        if change.table == "stops":
            trip_id = await ctx.db.scalar(
                select(Day.trip_id).where(Day.id == uuid.UUID(str(data["day_id"])))
            )
        else:
            trip_id = uuid.UUID(str(data["trip_id"]))
    except KeyError, ValueError:
        return None
    if trip_id is None or await ctx.db.get(TripMember, (trip_id, ctx.user.id)) is None:
        return None
    await lock_trip(ctx.db, trip_id)
    return trip_id


async def _versions_before(ctx: Ctx, change: SyncChange, trip_id: uuid.UUID) -> dict[str, int]:
    """Under the change's trip lock, before its handler runs: the versions of the trip's rows that
    it may move as a side effect."""
    return await _trip_versions(ctx, change.table, trip_id)


async def _record_bumps(
    ctx: Ctx, change: SyncChange, trip_id: uuid.UUID, before: dict[str, int]
) -> None:
    """After the handler, still under the trip lock: every other row of the trip it moved. These
    moves are this push's own (later changes of those rows accept them) and the answer reports
    them, so the client moves its queued changes of those rows along. Only what changed between
    two reads under one lock counts, never a version found afterwards."""
    after = await _trip_versions(ctx, change.table, trip_id)
    own = _key(change)
    for key, old in before.items():
        new = after.get(key)
        if key == own or new is None or new == old:
            continue
        name, _, raw = key.partition(":")
        ctx.bumps.append(Bump(table=name, id=uuid.UUID(raw), before=old, after=new))
        if ctx.expected_versions.get(key) == old:
            ctx.expected_versions[key] = new


def _own_bump(ctx: Ctx, change: SyncChange, version: int) -> bool:
    """Is the row ahead of the change's base_version only because earlier changes of this same
    push renumbered or detached it (it still was at the base when the push began)? Then the user
    did not clash with anyone: a foreign edit made before the push left it at another version,
    and one made while it ran moved it away from what the last change here left (`expected`)."""
    key = _key(change)
    return (
        ctx.start_versions.get(key) == change.base_version
        and ctx.expected_versions.get(key) == version
    )


def _is_undo_delete(change: SyncChange) -> bool:
    return change.deleted and change.table in ("days", "stops") and "undo_with" in change.data


async def _apply_undos(
    ctx: Ctx, changes: list[SyncChange], results: dict[int, ChangeResult]
) -> None:
    """Runs before everything else in the push: the marked day and stop deletes of each undo go
    in one transaction, and a refusal rejects every change of that undo, so none is half applied
    (stay nights and the trip's end date sort before the days)."""
    db = ctx.db
    user_id = ctx.user.id
    groups: list[set[str]] = []
    for index, change in enumerate(changes):
        if not _is_undo_delete(change):
            continue
        try:
            marker = UndoDelete.model_validate(change.data)
        except ValidationError as error:
            results[index] = _rejected(change, error)
            continue
        keys = {_key(change), *marker.undo_with}
        for other in [g for g in groups if g & keys]:
            keys |= other
            groups.remove(other)
        groups.append(keys)
    for keys in groups:
        try:
            current = await db.get(User, user_id)
            if current is None:
                raise RuntimeError("user vanished during sync")
            ctx.user = current
            await _apply_undo(ctx, changes, results, keys)
            await db.commit()
        except (HTTPException, ValidationError) as error:
            await db.rollback()
            for index, change in enumerate(changes):
                if _key(change) in keys and index not in results:
                    results[index] = _rejected(change, error)
        db.expire_all()


async def _version(db: AsyncSession, change: SyncChange) -> int | None:
    model = TABLES[change.table].model
    version: int | None = await db.scalar(select(model.version).where(model.id == change.id))
    return version


async def _move_for_undo(ctx: Ctx, access: TripAccess, change: SyncChange, current: bool) -> None:
    """Moves a stop to where the undo (`change`) puts it; the change's other fields follow in the
    normal loop. `current`: its `base_version` still is the stop's version."""
    # Only a stop of this trip: any other id is neither locked nor judged here.
    stop = await ctx.db.scalar(
        select(Stop)
        .join(Day, Day.id == Stop.day_id)
        .where(Stop.id == change.id, Day.trip_id == access.trip.id)
        .with_for_update(of=Stop)
        .execution_options(populate_existing=True)
    )
    place = {k: v for k, v in change.data.items() if k in ("day_id", "position")}
    body = StopUpdate(**place)
    if stop is None or stop.deleted_at is not None or stop.day_id == body.day_id:
        return  # nothing to move; the normal loop judges the change
    if not current:
        raise SyncRejected(409, "undo_outdated", "Changed since; the undo was not applied")
    await itinerary.update_stop(ctx.db, access, ctx.routing, change.id, body, commit=False)


async def _apply_undo(
    ctx: Ctx, changes: list[SyncChange], results: dict[int, ChangeResult], keys: set[str]
) -> None:
    db = ctx.db
    deletes = [
        (i, c)
        for i, c in enumerate(changes)
        if _is_undo_delete(c) and _key(c) in keys
        if i not in results
    ]
    if not deletes:
        return
    trip_ids: set[uuid.UUID] = set()
    for _, change in deletes:
        table = TABLES[change.table]
        row = await _find(ctx, table, change.id)
        if row is None:
            raise SyncRejected(404, "not_found", f"{table.name} row not found")
        trip_ids.add(await table.trip_id_of(ctx, row))  # type: ignore[misc]
    if len(trip_ids) != 1:
        raise SyncRejected(422, "invalid", "An undo covers one trip")
    trip_id = trip_ids.pop()
    await lock_trip(db, trip_id)
    access = await get_trip_access(db, ctx.user, trip_id, "editor")

    # FOR UPDATE also blocks uploads and notes being added to these rows until the delete commits.
    rows = {}
    for index, change in deletes:
        model = TABLES[change.table].model
        rows[index] = await db.scalar(
            select(model)
            .where(model.id == change.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    live = [(i, c) for i, c in deletes if rows[i].deleted_at is None]
    if any(rows[i].version != c.base_version for i, c in live):
        raise SyncRejected(409, "undo_outdated", "Changed since; the undo was not applied")
    day_ids = [c.id for _, c in live if c.table == "days"]
    stop_ids = [c.id for _, c in live if c.table == "stops"]
    # The other changes of the undo were made on the versions before what runs here, which moves,
    # renumbers and follows the stay's nights: such base versions move along.
    others = [
        c
        for c in changes
        if _key(c) in keys and c.base_version is not None and not _is_undo_delete(c)
    ]
    unchanged = [c for c in others if await _version(db, c) == c.base_version]
    before = await legs.snapshot(db, trip_id)
    # The undo's own moves first: a stop it takes off a day must leave before that day goes.
    for change in others:
        if change.table == "stops" and not change.deleted and "day_id" in change.data:
            await _move_for_undo(ctx, access, change, change in unchanged)
    # Only what this push deletes anyway is spared. A stop or booking the user moves stays
    # counted: the delete would run first and destroy it, so the undo is refused and the move
    # applies to the row as it is.
    spared = {c.id for c in changes if c.deleted and not _is_undo_delete(c)}
    if await itinerary.has_added_content(db, ctx.user.id, day_ids, stop_ids, spared):
        raise SyncRejected(409, "undo_has_content", "Content was added; the undo was not applied")

    if live:
        # The deletes of other undos in this push (a second stay's appended days) are renumbered by
        # this one: nobody else changed them, so their base versions move along too.
        pending = []
        for c in changes:
            if not _is_undo_delete(c) or _key(c) in keys or c.base_version is None:
                continue
            row = await _find(ctx, TABLES[c.table], c.id)
            if (
                row is not None
                and await TABLES[c.table].trip_id_of(ctx, row) == trip_id  # type: ignore[misc]
                and await _version(db, c) == c.base_version
            ):
                pending.append(c)
        for _, change in live:
            delete = itinerary.delete_day if change.table == "days" else itinerary.delete_stop
            await delete(
                db,
                access,
                ctx.routing,
                change.id,
                commit=False,
                keep_private_notes=True,
                spared_notes=spared,
            )
        for change in unchanged:
            change.base_version = await _version(db, change)
        await itinerary.finish(db, access, ctx.routing, before)
        for change in pending:
            change.base_version = await _version(db, change)
    for index, change in deletes:
        table = TABLES[change.table]
        results[index] = _result(table, await _load(db, table, change.id), "applied")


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
        coded = error.code if isinstance(error, CodedHTTPException) else None
        code = coded or _CODES.get(error.status_code, "error")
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


def _id_taken(table: SyncTable) -> SyncRejected:
    """An id the caller cannot see is rejected like any invalid id, so a sync create does not
    reveal that it exists in another trip. Shared tables (places) are visible to everyone."""
    if table.shared:
        return SyncRejected(409, "id_taken", "This id is already used")
    return SyncRejected(422, "invalid", "Invalid id")


def _same_value(table: SyncTable, row: Any, current: dict[str, Any], key: str, value: Any) -> bool:
    """Does the sent value already equal the stored one? A resend whose answer was lost carries
    the client's form ('09:00'), the row the parsed one ('09:00:00'); `checked_at` is stamped by
    the server, so only checked or not counts."""
    if table.same_value is not None and key == "checked_at":
        return table.same_value(row, key, value)
    stored = current.get(key, _MISSING)
    if stored == value:
        return True
    schema = getattr(table.to_row, "__self__", None)
    field = schema.model_fields.get(key) if isinstance(schema, type) else None  # type: ignore[attr-defined]
    if field is None or stored is _MISSING:
        return False
    adapter = TypeAdapter(field.annotation)
    try:
        return bool(adapter.dump_python(adapter.validate_python(value), mode="json") == stored)
    except ValidationError, TypeError, ValueError:
        return False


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
    if change.restore and (change.deleted or not updating):
        raise SyncRejected(422, "invalid", "A restore is an update with the base_version")
    data = {k: v for k, v in change.data.items() if k not in SERVER_KEYS | table.ignored}
    if table.normalize is not None:
        data = table.normalize(data)
    directives = {k: data.pop(k) for k in table.directives & data.keys()}

    row = await _find(ctx, table, change.id)

    if row is None:
        if updating:
            raise SyncRejected(404, "not_found", f"{table.name} row not found")
        if await db.get(table.model, change.id) is not None:
            # The row appeared after the lookup above (a concurrent create of the same id
            # committed in between): look again, a visible row is judged like an existing one.
            row = await _find(ctx, table, change.id)
            if row is None:
                raise _id_taken(table)
        else:
            scope = await _create_scope(ctx, change, data)
            try:
                before = await _trip_versions(ctx, change.table, scope) if scope else {}
                await handler(ctx, change.id, data)  # type: ignore[call-arg,arg-type]
                if scope:
                    await _record_bumps(ctx, change, scope, before)
            except NoteExists as clash:
                # The author's own live note for this target: a conflict carrying that row, so
                # the client can offer keep mine (an update of it) or keep theirs.
                return _result(table, clash.note, "conflict")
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
                    if (
                        isinstance(error, CodedHTTPException)
                        and error.code != "id_taken"
                        and await db.get(table.model, change.id) is None
                    ):
                        # Not an id race: nothing holds the id, the handler refused for its
                        # own reason. Keep its code and status.
                        raise error from None
                    raise _id_taken(table) from None
            else:
                return _result(table, await _load(db, table, change.id), "applied")

    current = _json(table, row)
    if not updating:
        # Create of an id that exists: a retry of the same create is a no-op, else a conflict.
        data = await without_dead_links(ctx, table, row, data)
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
    needed = table.delete_role if change.deleted else table.update_role
    if ROLE_RANK[membership.role] < ROLE_RANK[needed]:
        raise SyncRejected(403, "forbidden", "Not allowed for your role")

    if change.deleted:
        if row.deleted_at is not None:
            return _result(table, row, "applied")  # already deleted: idempotent
        if row.version != change.base_version and not _own_bump(ctx, change, row.version):
            return _result(table, row, "conflict")
        access = await get_trip_access(db, ctx.user, trip_id, needed)
        if change.table == "days" and change.data.get("undo_guard") is True:
            # Undo of 'Split this drive': the device cannot see photos and tracks of the day.
            await db.execute(select(Day.id).where(Day.id == row.id).with_for_update())
            if await itinerary.has_uploaded_content(db, row.id):
                raise SyncRejected(
                    409,
                    "split_undo_has_content",
                    "Days with photos or tracks were kept; the rest of the undo may have applied",
                )
        before = await _versions_before(ctx, change, trip_id)
        await handler(ctx, row, access)  # type: ignore[call-arg,arg-type]
        await _record_bumps(ctx, change, trip_id, before)
        return _result(table, await _load(db, table, change.id), "applied")

    restored_before: dict[str, int] | None = None
    if row.deleted_at is not None:
        if not change.restore:
            return _result(table, row, "conflict")
        # 'Keep mine' on a row someone else deleted: bring it back for everyone, then apply the
        # user's data like any update. Only when the user saw the deleted version.
        if row.version != change.base_version:
            return _result(table, row, "conflict")
        if table.restore is None:
            raise SyncRejected(409, "restore_impossible", "This row cannot be restored")
        access = await get_trip_access(db, ctx.user, trip_id, table.update_role)
        restored_before = await _versions_before(ctx, change, trip_id)
        await table.restore(ctx, row, access)
        row = await _load(db, table, change.id)
        current = _json(table, row)
    differing = {k: v for k, v in data.items() if not _same_value(table, row, current, k, v)}
    for key, trigger in table.keep_with.items():
        if key in data and trigger in differing:
            differing[key] = data[key]
    if restored_before is not None and not differing and not directives:
        await _record_bumps(ctx, change, trip_id, restored_before)
        return _result(table, row, "applied")
    if not differing and not directives:
        # Nothing to write, so no version bump. This holds for a stale base_version too: the row
        # already is what the client asks for, typically because the server shifted its position
        # when it inserted, moved or deleted a neighbour (day and stay positions), which bumps the
        # neighbour's version before the client's own position write for it arrives.
        return _result(table, row, "applied")
    if (
        differing
        and restored_before is None
        and row.version != change.base_version
        and not _own_bump(ctx, change, row.version)
    ):
        return _result(table, row, "conflict")
    access = await get_trip_access(db, ctx.user, trip_id, table.update_role)
    before = restored_before or await _versions_before(ctx, change, trip_id)
    await handler(ctx, row, access, differing | directives)  # type: ignore[call-arg,arg-type]
    await _record_bumps(ctx, change, trip_id, before)
    return _result(table, await _load(db, table, change.id), "applied")
