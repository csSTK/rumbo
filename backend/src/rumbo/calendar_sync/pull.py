"""Pulls changes made in members' external calendars back into Rumbo (the `calendar_pull` job).

Per account (one at a time) and per active link (`link_lock`, shared with the push job, so a
pull never interleaves with a push of the same link): the provider's change feed since the
stored token (`link.sync_token`; an expired token falls back to a full listing) is listed with
no database transaction open, then matched to the map rows by `rumbo_id` in one short
transaction that writes the link last, and only while it is still active. A change is only
acted on when the event's etag differs from the one stored by the push (the echo guard) and its
start or end differs from what was pushed.

- Stop event of an owner or editor, moved within the same local date, stop unchanged in Rumbo
  since the push (its content hash still matches; notes and order edits don't count):
  `planned_arrival` and `duration_minutes` are
  written through `itinerary_service.update_stop` as that member (normal edit, version bump).
  The map row then holds the new values, so the next push makes no call.
- The stop changed in Rumbo since the push: Rumbo wins, the event is overwritten by the next push
  (no note).
- A move to another date, a move by a viewer, or any change to a day, booking or lodging event:
  the stop or subject stays as it is, the row gets a note (`other_date_reverted`,
  `viewer_reverted`, `readonly_reverted`) and a hash that cannot match, so the push restores it.
- Deleted event: a stop of an owner or editor becomes `pending_removal` (the stop is untouched;
  the member confirms or keeps it); a viewer's stop event and every day, booking and lodging
  event get an empty `remote_id` and a note, and the next push creates the event again.
  Subjects that no longer exist are left to the push job.

Every row change that needs the push to act sets `link.last_pushed_at = NULL`. Provider calls
count against the account's per-run budget; a 429 backs the account off through
`next_allowed_at`, which the push job shares.

Logs carry ids and counts only: never tokens, passwords, titles or any event content.
"""

import logging
import uuid
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, TypeVar
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.auth.models import User
from rumbo.calendar_sync import accounts
from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.content import load_sync_content
from rumbo.calendar_sync.mapping import DesiredEvent, build_events
from rumbo.calendar_sync.models import CalendarAccount, CalendarEventMap, TripCalendarLink
from rumbo.calendar_sync.push import (
    DEFAULT_RETRY,
    MAX_BACKOFF,
    _Budget,
    _Interrupted,
    _LinkFailed,
    _StopAccount,
    _StopLink,
    link_lock,
    record_link_failure,
)
from rumbo.integrations.calendar.base import (
    AuthRevoked,
    CalendarError,
    CalendarEvent,
    CalendarProvider,
    CalendarUnavailable,
    ChangeSet,
    FullResyncRequired,
    NotFound,
    RateLimited,
)
from rumbo.trips import itinerary_service
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import StopUpdate
from rumbo.trips.models import Stop, Trip, TripMember

log = logging.getLogger(__name__)

T = TypeVar("T")
EDIT_ROLES = ("owner", "editor")


def _instant(value: datetime | date) -> datetime:
    if isinstance(value, datetime):
        return value
    return datetime(value.year, value.month, value.day, tzinfo=UTC)


def _zone(name: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(name or "UTC")
    except ZoneInfoNotFoundError, ValueError, OSError:
        return ZoneInfo("UTC")


async def pull_calendars(
    sessionmaker: async_sessionmaker[AsyncSession],
    now: datetime,
    providers: CalendarProviders,
    call_limit: int,
) -> int:
    """One run of the job: returns the number of remote changes acted on."""
    acc = CalendarAccount
    async with sessionmaker() as s:
        account_ids = list(
            await s.scalars(
                select(acc.id)
                .where(
                    acc.status == "active",
                    (acc.next_allowed_at.is_(None)) | (acc.next_allowed_at <= now),
                    select(TripCalendarLink.id)
                    .where(
                        TripCalendarLink.account_id == acc.id, TripCalendarLink.status == "active"
                    )
                    .exists(),
                )
                .order_by(acc.id)
            )
        )
    handled = 0
    for account_id in account_ids:
        try:
            handled += await _AccountPull(
                sessionmaker, account_id, now, providers, call_limit
            ).run()
        except Exception as exc:
            # The exception text may carry SQL parameters or provider details: type only.
            log.error("calendar pull failed for account %s: %s", account_id, type(exc).__name__)
    return handled


class _LinkDisabled(Exception):
    """The link left 'active' while its changes were listed; the apply transaction rolls back."""


class _AccountPull:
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
        self.handled = 0
        self.failed = False
        self.session: AsyncSession
        self.account: CalendarAccount
        self.provider: CalendarProvider

    async def run(self) -> int:
        async with self.sessionmaker() as self.session:
            account = await self.session.get(CalendarAccount, self.account_id)
            if account is None or account.status != "active":
                return 0
            if account.next_allowed_at is not None and account.next_allowed_at > self.now:
                return 0
            self.account = account
            link_ids = list(
                await self.session.scalars(
                    select(TripCalendarLink.id)
                    .where(
                        TripCalendarLink.account_id == account.id,
                        TripCalendarLink.status == "active",
                        or_(
                            TripCalendarLink.next_allowed_at.is_(None),
                            TripCalendarLink.next_allowed_at <= self.now,
                        ),
                    )
                    .order_by(
                        TripCalendarLink.last_pulled_at.asc().nulls_first(), TripCalendarLink.id
                    )
                )
            )
            await self.session.commit()  # no transaction stays open during provider calls
            await self._pull_links(link_ids)
            if not self.failed and (account.failure_count or account.next_allowed_at):
                await self._set_account(failure_count=0, next_allowed_at=None)
            await self.session.commit()
            log.info("calendar pull account %s: %d changes", self.account_id, self.handled)
            return self.handled

    async def _pull_links(self, link_ids: list[uuid.UUID]) -> None:
        try:
            self.provider = accounts.provider_for(self.account, self.providers)
        except AuthRevoked:
            await self._auth_failed()
            return
        try:
            for link_id in link_ids:
                try:
                    await self._pull_link(link_id)
                except _StopAccount:
                    break
                except _StopLink:
                    continue
        finally:
            await self.provider.aclose()

    async def _pull_link(self, link_id: uuid.UUID) -> None:
        stopped: _Interrupted | None = None
        async with link_lock(self.sessionmaker, link_id) as got:
            if not got:  # another worker has it
                return
            try:
                async with self.sessionmaker() as rs:
                    link = await rs.get(TripCalendarLink, link_id)
                if link is None or link.status != "active":
                    return
                changes = await self._list(link)  # no transaction open
                try:
                    async with self.sessionmaker() as ls, ls.begin():
                        self.handled += await _LinkPull(ls, link, self.now).apply(changes)
                except _LinkDisabled:
                    return  # disabled meanwhile: nothing is stored
            except _LinkFailed as exc:  # stored with its back-off, in its own short transaction
                await record_link_failure(self.sessionmaker, link_id, exc.code, self.now)
                stopped = exc
            except _Interrupted as exc:
                stopped = exc
        if stopped is not None:
            raise stopped

    async def _list(self, link: TripCalendarLink) -> ChangeSet:
        try:
            first: ChangeSet = await self._call(
                self.provider.list_changes(link.calendar_id, link.sync_token)
            )
            return first
        except FullResyncRequired:
            full: ChangeSet = await self._call(self.provider.list_changes(link.calendar_id, None))
            return full

    # -- provider calls and account state --------------------------------------------------

    async def _call(self, call: Any) -> Any:
        """One provider call against the account's budget."""
        try:
            self.budget.spend()
        except _StopAccount:
            call.close()
            raise
        try:
            return await call
        except FullResyncRequired:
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
        except NotFound:
            log.warning("calendar pull: calendar of account %s not found", self.account_id)
            raise _LinkFailed("calendar_gone") from None
        except CalendarError:
            log.warning("calendar pull: provider error for account %s", self.account_id)
            raise _LinkFailed("provider_error") from None

    async def _back_off(self, wait: timedelta | None) -> None:
        failures = self.account.failure_count + 1
        delay: timedelta = wait or min(DEFAULT_RETRY * 2 ** (failures - 1), MAX_BACKOFF)
        self.failed = True
        await self._set_account(
            failure_count=failures, next_allowed_at=self.now + min(delay, MAX_BACKOFF)
        )
        log.info("calendar pull: account %s deferred (%d failures)", self.account_id, failures)

    async def _auth_failed(self) -> None:
        self.failed = True
        self.account.status = "reconnect_needed"
        log.warning("calendar pull: account %s needs reconnecting", self.account_id)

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


class _LinkPull:
    """Applies one change set to one link, inside the caller's transaction."""

    def __init__(self, ls: AsyncSession, link: TripCalendarLink, now: datetime) -> None:
        self.ls = ls
        self.link = link
        self.now = now
        self.acted = 0
        self.needs_push = False
        self.applied: list[CalendarEventMap] = []
        self.role: str | None = None
        self._desired: dict[str, str] | None = None

    async def apply(self, changes: ChangeSet) -> int:
        ls, link = self.ls, self.link
        rows = {
            r.rumbo_id: r
            for r in await ls.scalars(
                select(CalendarEventMap).where(CalendarEventMap.link_id == link.id)
            )
        }
        self.role = await ls.scalar(
            select(TripMember.role).where(
                TripMember.trip_id == link.trip_id, TripMember.user_id == link.user_id
            )
        )
        seen: set[str] = set()
        for ev in changes.changed:
            if ev.rumbo_id is None:
                continue
            seen.add(ev.rumbo_id)
            row = rows.get(ev.rumbo_id)
            if row is not None and row.state != "delete_remote" and row.remote_id:
                if ev.remote_id and ev.remote_id != row.remote_id:
                    continue  # a copy of the event, not the one Rumbo wrote
                await self._changed(row, ev)
        await ls.flush()

        content = await load_sync_content(ls, link.trip_id, link.user_id)
        desired: dict[str, DesiredEvent] = (
            {d.rumbo_id: d for d in build_events(content)} if content is not None else {}
        )
        for row in self.applied:
            want = desired.get(row.rumbo_id)
            if want is not None:
                row.content_hash = want.content_hash
                row.pushed_version = want.version
                row.pushed_start = _instant(want.event.start)
                row.pushed_end = _instant(want.event.end)

        if content is not None:
            deleted = set(changes.deleted)
            if changes.full:
                deleted |= {
                    r.remote_id
                    for r in rows.values()
                    if r.rumbo_id not in seen and r.remote_id and r.state == "synced"
                }
            for row in rows.values():
                if row.remote_id and row.remote_id in deleted and row.state == "synced":
                    self._deleted(row, row.rumbo_id in desired)

        values: dict[str, Any] = {"sync_token": changes.next_token, "last_pulled_at": self.now}
        if self.needs_push:
            values["last_pushed_at"] = None
        # The link is written last and only while it is active (rows first, like mark_removing);
        # a disabled link rolls the whole change back.
        stored = await ls.execute(
            update(TripCalendarLink)
            .where(TripCalendarLink.id == link.id, TripCalendarLink.status == "active")
            .values(**values)
        )
        if stored.rowcount == 0:  # type: ignore[attr-defined]
            raise _LinkDisabled
        log.info("calendar pull link %s: %d changes", link.id, self.acted)
        return self.acted

    # -- changed events --------------------------------------------------------------------

    async def _changed(self, row: CalendarEventMap, ev: CalendarEvent) -> None:
        if row.state == "pending_removal":  # the user restored the event
            row.state = "synced"
            row.note_code = None
            row.note_at = None
        elif ev.etag == row.remote_etag:
            return  # our own write coming back
        start, end = _instant(ev.start), _instant(ev.end)
        if row.pushed_start == start and row.pushed_end == end:
            row.remote_etag = ev.etag  # something we do not sync changed
            return
        self.acted += 1
        if row.subject_kind != "stop":
            self._revert(row, ev, "readonly_reverted")
        elif self.role not in EDIT_ROLES:
            self._revert(row, ev, "viewer_reverted")
        else:
            await self._stop_moved(row, ev)

    def _revert(self, row: CalendarEventMap, ev: CalendarEvent | None, code: str | None) -> None:
        """Make the next push overwrite the event (`ev` is its current state, for the etag)."""
        row.content_hash = ""
        if ev is not None:
            row.remote_etag = ev.etag
        if code is not None:
            row.note_code = code
            row.note_at = self.now
        self.needs_push = True

    async def _stop_moved(self, row: CalendarEventMap, ev: CalendarEvent) -> None:
        stop = await self.ls.get(Stop, row.subject_id)
        if stop is None or stop.deleted_at is not None:
            row.remote_etag = ev.etag  # the push job removes the event
            return
        if await self._edited_in_rumbo(row):
            self._revert(row, ev, None)  # event fields edited in Rumbo since the push: Rumbo wins
            return
        zone = _zone(row.pushed_tz)
        if (
            ev.all_day
            or row.pushed_start is None
            or not isinstance(ev.start, datetime)
            or not isinstance(ev.end, datetime)
        ):
            self._revert(row, ev, "other_date_reverted")
            return
        start, end = ev.start.astimezone(zone), ev.end.astimezone(zone)
        if start.date() != row.pushed_start.astimezone(zone).date():
            self._revert(row, ev, "other_date_reverted")
            return
        minutes = round((end - start).total_seconds() / 60)
        if minutes < 1:
            self._revert(row, ev, "readonly_reverted")
            return
        values: dict[str, Any] = {
            "planned_arrival": time(start.hour, start.minute),
            "duration_minutes": minutes,
        }
        if stop.planned_departure is not None:
            leave = time(end.hour, end.minute)
            # a departure before the arrival means the next day, so an event past midnight keeps it
            values["planned_departure"] = leave if minutes < 24 * 60 else None
        access = await self._access()
        try:
            async with self.ls.begin_nested():
                await itinerary_service.update_stop(
                    self.ls, access, None, stop.id, StopUpdate(**values), commit=False
                )
        except ValidationError, HTTPException:
            self._revert(row, ev, "readonly_reverted")
            return
        row.remote_etag = ev.etag
        row.state = "synced"
        self.applied.append(row)

    async def _edited_in_rumbo(self, row: CalendarEventMap) -> bool:
        """Whether what the event shows (times, zones, title) differs from what was pushed.

        Compares the content hash, not the stop version: a notes edit or a reorder bumps the
        version but leaves the event as pushed, so a calendar move after it still applies.
        """
        if self._desired is None:
            content = await load_sync_content(self.ls, self.link.trip_id, self.link.user_id)
            self._desired = (
                {d.rumbo_id: d.content_hash for d in build_events(content)}
                if content is not None
                else {}
            )
        want = self._desired.get(row.rumbo_id)
        return want is None or want != row.content_hash

    async def _access(self) -> TripAccess:
        trip = await self.ls.get(Trip, self.link.trip_id)
        user = await self.ls.get(User, self.link.user_id)
        assert trip is not None and user is not None and self.role is not None  # noqa: S101
        return TripAccess(trip=trip, user=user, role=self.role)

    # -- deleted events --------------------------------------------------------------------

    def _deleted(self, row: CalendarEventMap, subject_exists: bool) -> None:
        if not subject_exists:
            row.remote_id = ""  # the push job drops the row
            self.needs_push = True
            return
        self.acted += 1
        if row.subject_kind == "stop" and self.role in EDIT_ROLES:
            row.state = "pending_removal"
            return
        row.remote_id = ""
        row.remote_etag = None
        self._revert(
            row,
            None,
            "viewer_reverted" if row.subject_kind == "stop" else "readonly_reverted",
        )
