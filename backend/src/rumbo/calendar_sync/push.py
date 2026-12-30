"""Pushes trips into members' external calendars (the diff behind the `calendar_push` job).

Per account (one at a time): the links that need work are the active links whose trip changed
since `last_pushed_at` (or that were never pushed, or not checked for six hours) and the links
in 'removing'. One link is worked on by one run at a time (`link_lock`: a session-level
advisory lock on an idle connection, no row lock and no open transaction). Provider calls never
run inside a database transaction: the state is read in a short transaction, every provider call
runs with none open, and each result is written in its own short transaction (map row first,
the link last, the order `links.mark_removing` uses). A link disabled meanwhile keeps the events
created so far in the map, so the next run deletes them. The desired events (`mapping.py`) are
diffed against `calendar_event_map` by `rumbo_id` and content hash: missing events are created,
changed ones updated, and rows whose subject is gone are deleted remotely and locally (a
Rumbo-side delete is never a pending item). Only events in the map are ever deleted, so the
user's own events in the same calendar are never touched.

Work that cannot finish (rate limit, provider error, per-account call budget) is left undone:
the link keeps its old `last_pushed_at`, so the next run picks it up again; nothing is dropped.
A calendar that is gone (`calendar_gone`) or events the provider keeps rejecting
(`provider_error`; the other events of the trip are still pushed) are stored on the link with a
growing back-off (`error_code`, `failure_count`, `next_allowed_at`, shared with the pull job):
neither job calls the provider for the link before `next_allowed_at`, a link with an error is
retried after it, and a push that finishes cleanly clears all three.
Conventions for the pull job: a map row with a `content_hash` that cannot match (e.g. '') is
overwritten on the next push, a row with an empty `remote_id` (its event was deleted in the
calendar) is created again and keeps its note, and setting a link's `last_pushed_at` to NULL
forces a re-diff.
`pushed_start`/`pushed_end` of an all-day event hold its dates as midnight UTC.

Logs carry ids and counts only: never tokens, passwords, titles or any event content.
"""

import logging
import uuid
from collections.abc import AsyncIterator, Awaitable
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime, timedelta
from typing import Any, TypeVar

from sqlalchemy import ColumnElement, and_, delete, exists, func, or_, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.calendar_sync import accounts
from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.content import load_sync_content
from rumbo.calendar_sync.mapping import DesiredEvent, build_events
from rumbo.calendar_sync.models import CalendarAccount, CalendarEventMap, TripCalendarLink
from rumbo.integrations.calendar.base import (
    AuthRevoked,
    CalendarError,
    CalendarEvent,
    CalendarProvider,
    CalendarUnavailable,
    Forbidden,
    NotFound,
    PreconditionFailed,
    RateLimited,
)
from rumbo.trips.models import Day, Lodging, Place, Stop, Trip

log = logging.getLogger(__name__)

# Trips are re-diffed at least this often even without a detected change (e.g. a renamed place).
RECHECK_AFTER = timedelta(hours=6)
# `last_pushed_at` is taken this far before the load, so a change committed while we load is
# seen by the next run (a redundant diff makes no calls).
SNAPSHOT_MARGIN = timedelta(seconds=10)
# A disconnecting account that still cannot be cleaned up after this long is deleted anyway.
DISCONNECT_GRACE = timedelta(hours=24)
DEFAULT_RETRY = timedelta(seconds=60)
MAX_BACKOFF = timedelta(hours=1)

T = TypeVar("T")


class _Interrupted(Exception):
    """Work stopped before the link was finished; what was done so far is committed."""


class _StopLink(_Interrupted):
    """This link is deferred; other links of the account may go on."""


class _LinkFailed(_StopLink):
    """The provider failed for this link as a whole (`code` is stored on the link)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class _RejectedEvent(Exception):
    """The provider refused one event call; the other events of the link go on. `read_only`:
    the answer was 403 (the user may not write to the calendar)."""

    def __init__(self, read_only: bool = False) -> None:
        super().__init__()
        self.read_only = read_only


class _StopAccount(_Interrupted):
    """Rate limit, auth failure, unreachable provider or no budget left: stop the account."""


class _Plan:
    """What one active link should look like, read in a short transaction."""

    def __init__(self, desired: dict[str, DesiredEvent], snapshot: datetime) -> None:
        self.desired = desired
        self.snapshot = snapshot


class _Budget:
    def __init__(self, calls: int) -> None:
        self.left = calls

    def spend(self) -> None:
        if self.left <= 0:
            raise _StopAccount
        self.left -= 1


@asynccontextmanager
async def link_lock(
    sessionmaker: async_sessionmaker[AsyncSession], link_id: uuid.UUID
) -> AsyncIterator[bool]:
    """Try to become the only worker of one link (push and pull share it); yields whether it
    worked.

    A session-level advisory lock on a dedicated autocommit connection: while it is held no
    transaction is open and no row is locked. A connection that cannot release the lock is
    dropped, which releases it."""
    engine = sessionmaker.kw["bind"]
    assert isinstance(engine, AsyncEngine)  # noqa: S101
    async with engine.connect() as conn:
        await conn.execution_options(isolation_level="AUTOCOMMIT")
        key = (
            await conn.execute(
                text("SELECT hashtextextended('calendar_link:' || CAST(:id AS text), 0)"),
                {"id": str(link_id)},
            )
        ).scalar_one()
        try:
            got = bool(
                (await conn.execute(text("SELECT pg_try_advisory_lock(:k)"), {"k": key})).scalar()
            )
            yield got
        finally:
            # Also after a cancelled or failed acquire (the server may have granted the lock):
            # unlocking what is not held is harmless; a connection that cannot say is dropped.
            try:
                await conn.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": key})
            except BaseException:
                await conn.invalidate()
                raise


async def record_link_failure(
    sessionmaker: async_sessionmaker[AsyncSession], link_id: uuid.UUID, code: str, now: datetime
) -> None:
    """Store why a link failed and when the jobs may call the provider for it again (one short
    transaction; the wait doubles with every failure up to `MAX_BACKOFF`)."""
    async with sessionmaker() as ws, ws.begin():
        failures = (
            await ws.scalar(
                select(TripCalendarLink.failure_count).where(TripCalendarLink.id == link_id)
            )
            or 0
        ) + 1
        delay = min(DEFAULT_RETRY * 2 ** min(failures - 1, 16), MAX_BACKOFF)
        await ws.execute(
            update(TripCalendarLink)
            .where(TripCalendarLink.id == link_id)
            .values(
                error_code=code,
                failure_count=failures,
                next_allowed_at=now + delay,
                updated_at=TripCalendarLink.updated_at,
            )
        )
    log.info("calendar link %s failed (%s, %d failures)", link_id, code, failures)


def _trip_changed_at() -> ColumnElement[Any]:
    """Latest change of everything the mapping reads, as a correlated expression on a link."""
    link = TripCalendarLink

    def latest(column: Any, *where: Any, joins: tuple[Any, ...] = ()) -> Any:
        q = select(func.max(column))
        for target, on in joins:
            q = q.join(target, on)
        return q.where(*where).correlate(link).scalar_subquery()

    stop_days = ((Day, Day.id == Stop.day_id),)
    return func.greatest(
        select(Trip.updated_at).where(Trip.id == link.trip_id).correlate(link).scalar_subquery(),
        select(User.updated_at).where(User.id == link.user_id).correlate(link).scalar_subquery(),
        latest(Day.updated_at, Day.trip_id == link.trip_id),
        latest(Lodging.updated_at, Lodging.trip_id == link.trip_id),
        latest(Booking.updated_at, Booking.trip_id == link.trip_id),
        latest(Stop.updated_at, Day.trip_id == link.trip_id, joins=stop_days),
        latest(
            Place.updated_at,
            Day.trip_id == link.trip_id,
            joins=((Stop, Stop.place_id == Place.id), (Day, Day.id == Stop.day_id)),
        ),
    )


def _needs_push(now: datetime) -> ColumnElement[bool]:
    link = TripCalendarLink
    return and_(
        or_(link.next_allowed_at.is_(None), link.next_allowed_at <= now),
        or_(
            link.status == "removing",
            and_(
                link.status == "active",
                or_(
                    link.last_pushed_at.is_(None),
                    link.last_pushed_at < now - RECHECK_AFTER,
                    link.error_code.is_not(None),  # retried after its back-off, cleared on success
                    _trip_changed_at() > link.last_pushed_at,
                ),
            ),
        ),
    )


async def push_calendars(
    sessionmaker: async_sessionmaker[AsyncSession],
    now: datetime,
    providers: CalendarProviders,
    call_limit: int,
) -> int:
    """One run of the job: returns the number of provider writes (create, update, delete)."""
    acc = CalendarAccount
    async with sessionmaker() as s:
        account_ids = list(
            await s.scalars(
                select(acc.id)
                .where(
                    or_(
                        and_(
                            acc.status == "disconnecting",
                            acc.updated_at < now - DISCONNECT_GRACE,
                        ),
                        and_(
                            acc.status.in_(("active", "disconnecting")),
                            or_(acc.next_allowed_at.is_(None), acc.next_allowed_at <= now),
                            or_(
                                acc.status == "disconnecting",
                                exists().where(
                                    TripCalendarLink.account_id == acc.id, _needs_push(now)
                                ),
                            ),
                        ),
                    )
                )
                .order_by(acc.id)
            )
        )
    handled = 0
    for account_id in account_ids:
        try:
            handled += await _AccountPush(
                sessionmaker, account_id, now, providers, call_limit
            ).run()
        except Exception as exc:
            # The exception text may carry SQL parameters or provider details: type only.
            log.error("calendar push failed for account %s: %s", account_id, type(exc).__name__)
    return handled


class _AccountPush:
    def __init__(
        self,
        sessionmaker: async_sessionmaker[AsyncSession],
        account_id: uuid.UUID,
        now: datetime,
        providers: CalendarProviders,
        call_limit: int,
    ) -> None:
        self.sessionmaker = sessionmaker
        self.account_id = account_id
        self.now = now
        self.providers = providers
        self.budget = _Budget(call_limit)
        self.writes = 0
        self.failed = False
        self.session: AsyncSession
        self.account: CalendarAccount
        self.provider: CalendarProvider

    @property
    def disconnecting(self) -> bool:
        return self.account.status == "disconnecting"

    async def run(self) -> int:
        async with self.sessionmaker() as self.session:
            account = await self.session.get(CalendarAccount, self.account_id)
            if account is None or account.status == "reconnect_needed":
                return 0
            self.account = account
            if self.disconnecting and account.updated_at < self.now - DISCONNECT_GRACE:
                await self._delete_account()
                return 0
            if account.next_allowed_at is not None and account.next_allowed_at > self.now:
                return 0
            link_ids = list(
                await self.session.scalars(
                    select(TripCalendarLink.id)
                    .where(
                        TripCalendarLink.account_id == account.id,
                        _needs_push(self.now)
                        if not self.disconnecting
                        else TripCalendarLink.status == "removing",
                    )
                    .order_by(TripCalendarLink.id)
                )
            )
            await self.session.commit()  # no transaction stays open during provider calls
            if link_ids:
                await self._push_links(link_ids)
            if self.disconnecting and not self.failed:
                left = await self.session.scalar(
                    select(func.count())
                    .select_from(TripCalendarLink)
                    .where(TripCalendarLink.account_id == account.id)
                )
                if not left:
                    await self._delete_account()
                    return self.writes
            if not self.failed and (account.failure_count or account.next_allowed_at):
                await self._set_account(failure_count=0, next_allowed_at=None)
            await self.session.commit()
            log.info("calendar push account %s: %d writes", self.account_id, self.writes)
            return self.writes

    async def _push_links(self, link_ids: list[uuid.UUID]) -> None:
        try:
            self.provider = accounts.provider_for(self.account, self.providers)
        except AuthRevoked:
            await self._auth_failed()
            return
        try:
            for link_id in link_ids:
                try:
                    await self._push_link(link_id)
                except _StopAccount:
                    break
                except _StopLink:
                    continue
        finally:
            await self.provider.aclose()

    async def _push_link(self, link_id: uuid.UUID) -> None:
        stopped: _Interrupted | None = None
        async with link_lock(self.sessionmaker, link_id) as got:
            if not got:  # another worker has it
                return
            try:
                async with self.sessionmaker() as rs:
                    link = await rs.get(TripCalendarLink, link_id)
                    if link is None:
                        return
                    if link.status == "removing":
                        rows = list(
                            await rs.scalars(
                                select(CalendarEventMap)
                                .where(CalendarEventMap.link_id == link.id)
                                .order_by(CalendarEventMap.id)
                            )
                        )
                        plan = None
                    elif not self.disconnecting:
                        rows, plan = await self._plan(rs, link)
                    else:
                        return
                # The read transaction is closed: provider calls run with none open.
                if link.status == "removing":
                    await self._remove_link(link, rows)
                elif plan is not None:
                    await self._sync_link(link, rows, plan)
            except _Interrupted as exc:
                stopped = exc
            except NotFound:  # the calendar itself is gone: other links go on
                log.warning("calendar push: calendar of account %s not found", self.account_id)
                await record_link_failure(self.sessionmaker, link_id, "calendar_gone", self.now)
                stopped = _StopLink()
        if stopped is not None:
            raise stopped

    # -- active link ---------------------------------------------------------------------

    async def _plan(
        self, rs: AsyncSession, link: TripCalendarLink
    ) -> tuple[list[CalendarEventMap], _Plan | None]:
        db_now = await rs.scalar(select(func.now()))
        assert db_now is not None  # noqa: S101
        content = await load_sync_content(rs, link.trip_id, link.user_id)
        if content is None:  # trip gone: the cleanup arrives through mark_removing
            return [], None
        desired = {d.rumbo_id: d for d in build_events(content)}
        rows = list(
            await rs.scalars(select(CalendarEventMap).where(CalendarEventMap.link_id == link.id))
        )
        return rows, _Plan(desired, db_now - SNAPSHOT_MARGIN)

    async def _sync_link(
        self, link: TripCalendarLink, rows_list: list[CalendarEventMap], plan: _Plan
    ) -> None:
        desired = plan.desired
        rows = {r.rumbo_id: r for r in rows_list}
        rejected = 0
        forbidden = 0
        for rumbo_id, gone in rows.items():
            if rumbo_id not in desired:
                try:
                    if gone.state != "pending_removal" and gone.remote_id:  # else already gone
                        await self._call(
                            self.provider.delete_event(link.calendar_id, gone.remote_id)
                        )
                        self.writes += 1
                except _RejectedEvent as exc:
                    rejected += 1
                    forbidden += exc.read_only
                    continue
                await self._write(delete(CalendarEventMap).where(CalendarEventMap.id == gone.id))
        for rumbo_id, want in desired.items():
            current = rows.get(rumbo_id)
            try:
                if current is None:
                    await self._create(link, want)
                elif not current.remote_id:  # the pull job found the event gone: recreate it
                    await self._create(link, want, current)
                elif current.state == "pending_removal":
                    continue  # removed in the calendar; waits for the user's decision
                elif current.content_hash != want.content_hash:
                    await self._update(link, current, want)
                elif current.pushed_version != want.version:
                    # Changed in a way the event does not show (notes, order): no provider call,
                    # but the pull job compares the version to see whether Rumbo edited the stop
                    # since.
                    await self._write(
                        update(CalendarEventMap)
                        .where(CalendarEventMap.id == current.id)
                        .values(pushed_version=want.version)
                    )
            except _RejectedEvent as exc:
                rejected += 1  # skipped (counted); the rest of the trip is still pushed
                forbidden += exc.read_only
        if rejected:
            log.warning("calendar push: link %s: %d events rejected", link.id, rejected)
            # Read-only only when every refused call was a 403; a mix stays a provider error.
            code = "calendar_read_only" if forbidden == rejected else "provider_error"
            await record_link_failure(self.sessionmaker, link.id, code, self.now)
            return
        await self._write(
            update(TripCalendarLink)
            .where(TripCalendarLink.id == link.id, TripCalendarLink.status == "active")
            .values(
                last_pushed_at=plan.snapshot,
                error_code=None,
                failure_count=None,
                next_allowed_at=None,
            )
        )

    async def _write(self, statement: Any) -> None:
        async with self.sessionmaker() as ws, ws.begin():
            await ws.execute(statement)

    async def _create(
        self,
        link: TripCalendarLink,
        want: DesiredEvent,
        row: CalendarEventMap | None = None,
    ) -> None:
        """Create the event; `row` is an existing map row whose remote event is gone (its note
        stays)."""
        cal, event = link.calendar_id, want.event
        existing: CalendarEvent | None = None
        if self.account.provider == "google":
            # A retry after a lost answer: adopt the event instead of creating a second one.
            existing = await self._call(self.provider.find_by_rumbo_id(cal, want.rumbo_id))
        saved: CalendarEvent
        if existing is None:
            try:
                saved = await self._call(self.provider.create_event(cal, event))
            except PreconditionFailed:  # CalDAV: the deterministic UID already exists
                existing = await self._call(self.provider.find_by_rumbo_id(cal, want.rumbo_id))
                if existing is None:
                    raise _RejectedEvent from None
        if existing is not None:
            assert existing.remote_id  # noqa: S101
            saved = await self._call(
                self.provider.update_event(cal, existing.remote_id, event, None)
            )
        self.writes += 1
        await self._record(link, want, saved, row.id if row is not None else None)

    async def _update(
        self, link: TripCalendarLink, row: CalendarEventMap, want: DesiredEvent
    ) -> None:
        cal = link.calendar_id
        try:
            saved = await self._call(
                self.provider.update_event(cal, row.remote_id, want.event, row.remote_etag)
            )
        except PreconditionFailed, NotFound:
            # Changed remotely (the last write wins) or gone (the pull job notices that).
            try:
                current = await self._call(self.provider.get_event(cal, row.remote_id))
            except NotFound:
                return
            try:
                saved = await self._call(
                    self.provider.update_event(cal, row.remote_id, want.event, current.etag)
                )
            except PreconditionFailed, NotFound:
                raise _RejectedEvent from None
        self.writes += 1
        await self._record(link, want, saved, row.id)

    async def _record(
        self,
        link: TripCalendarLink,
        want: DesiredEvent,
        saved: CalendarEvent,
        row_id: uuid.UUID | None,
    ) -> None:
        """Store the provider's answer in one short transaction (the map row, the link only
        read). When the link was disabled meanwhile the row is still stored, so the next run
        deletes the event, and this run stops."""
        event = want.event
        link_active = True
        try:
            async with self.sessionmaker() as ws, ws.begin():
                row = await ws.get(CalendarEventMap, row_id) if row_id is not None else None
                if row is None:
                    row = CalendarEventMap(
                        link_id=link.id,
                        subject_kind=want.subject_kind,
                        subject_id=want.subject_id,
                        rumbo_id=want.rumbo_id,
                        remote_id=saved.remote_id or "",
                        state="synced",
                    )
                    ws.add(row)
                row.remote_id = saved.remote_id or row.remote_id
                row.remote_etag = saved.etag
                row.content_hash = want.content_hash
                row.pushed_version = want.version
                row.pushed_start = _instant(event.start)
                row.pushed_end = _instant(event.end)
                row.pushed_tz = event.tz
                if row.state != "delete_remote":
                    row.state = "synced"
                await ws.flush()
                link_active = (
                    await ws.scalar(
                        select(TripCalendarLink.status).where(TripCalendarLink.id == link.id)
                    )
                    == "active"
                )
        except IntegrityError:
            # The link is gone (the trip was deleted for good): nothing owns the event any more.
            if saved.remote_id:
                try:
                    await self.provider.delete_event(link.calendar_id, saved.remote_id)
                except CalendarError:
                    log.warning("calendar push: orphaned event of account %s", self.account_id)
            raise _StopLink from None
        if not link_active:
            raise _StopLink

    # -- removing link -------------------------------------------------------------------

    async def _remove_link(self, link: TripCalendarLink, rows: list[CalendarEventMap]) -> None:
        rejected = 0
        for row in rows:
            try:
                if row.state != "pending_removal" and row.remote_id:
                    await self._call(self.provider.delete_event(link.calendar_id, row.remote_id))
                    self.writes += 1
            except _RejectedEvent:
                rejected += 1  # kept in the map: the next run tries again
                continue
            await self._write(delete(CalendarEventMap).where(CalendarEventMap.id == row.id))
        if rejected and link.updated_at < self.now - DISCONNECT_GRACE:
            # `updated_at` dates the switch to removing (failures keep it): give up on the
            # remote events so the user can sync the trip again.
            log.warning("calendar push: link %s: giving up %d deletions", link.id, rejected)
            await self._write(delete(CalendarEventMap).where(CalendarEventMap.link_id == link.id))
        elif rejected:
            log.warning("calendar push: link %s: %d deletions rejected", link.id, rejected)
            await record_link_failure(self.sessionmaker, link.id, "provider_error", self.now)
            return
        await self._write(
            delete(TripCalendarLink).where(
                TripCalendarLink.id == link.id, TripCalendarLink.status == "removing"
            )
        )

    # -- provider calls and account state --------------------------------------------------

    async def _call(self, call: Awaitable[T]) -> T:
        """One provider call against the account's budget. NotFound and PreconditionFailed
        go to the caller, a refused call raises `_RejectedEvent`; everything else is handled
        here."""
        try:
            self.budget.spend()
        except _StopAccount:
            call.close()  # type: ignore[attr-defined]
            raise
        try:
            return await call
        except NotFound, PreconditionFailed:
            raise
        except RateLimited as exc:
            await self._back_off(timedelta(seconds=exc.retry_after) if exc.retry_after else None)
            raise _StopAccount from None
        except AuthRevoked:
            await self._auth_failed()
            raise _StopAccount from None
        except CalendarUnavailable:
            await self._back_off(None)
            raise _StopAccount from None
        except Forbidden:
            log.warning("calendar push: calendar of account %s refuses writes", self.account_id)
            raise _RejectedEvent(read_only=True) from None
        except CalendarError:
            log.warning("calendar push: provider error for account %s", self.account_id)
            raise _RejectedEvent from None

    async def _back_off(self, wait: timedelta | None) -> None:
        failures = self.account.failure_count + 1
        delay: timedelta = wait or min(DEFAULT_RETRY * 2 ** (failures - 1), MAX_BACKOFF)
        self.failed = True
        await self._set_account(
            failure_count=failures, next_allowed_at=self.now + min(delay, MAX_BACKOFF)
        )
        log.info("calendar push: account %s deferred (%d failures)", self.account_id, failures)

    async def _auth_failed(self) -> None:
        self.failed = True
        if self.disconnecting:
            # Keep waiting for the grace period; do not touch `updated_at` (it dates the
            # disconnect).
            await self._set_account(next_allowed_at=self.now + MAX_BACKOFF)
        else:
            self.account.status = "reconnect_needed"
            await self.session.commit()
        log.warning("calendar push: account %s needs reconnecting", self.account_id)

    async def _set_account(self, **values: Any) -> None:
        """Write account state without bumping `updated_at` and commit it at once."""
        await self.session.execute(
            update(CalendarAccount)
            .where(CalendarAccount.id == self.account_id)
            .values(**values, updated_at=CalendarAccount.updated_at)
        )
        for key, value in values.items():
            set_committed_value(self.account, key, value)
        await self.session.commit()

    async def _delete_account(self) -> None:
        # Links and event map rows go with it (ON DELETE CASCADE); the credentials are gone.
        await self.session.execute(
            delete(CalendarAccount).where(CalendarAccount.id == self.account_id)
        )
        await self.session.commit()
        log.info("calendar push: account %s removed", self.account_id)


def _instant(value: datetime | date) -> datetime:
    if isinstance(value, datetime):
        return value
    return datetime(value.year, value.month, value.day, tzinfo=UTC)
