"""In-memory CalendarProvider for feature and job tests (never used in production).

Records every call in `calls` as `(method, calendar_id, detail)` and keeps events per calendar.
`flavor="google"` generates opaque remote ids; `flavor="caldav"` derives the remote id from the
rumbo_id (a deterministic UID) and makes a create of an existing UID raise PreconditionFailed.
"""

from __future__ import annotations

import dataclasses
from collections import deque
from datetime import date, datetime
from typing import Literal

from rumbo.integrations.calendar.base import (
    CalendarEvent,
    CalendarInfo,
    ChangeSet,
    FullResyncRequired,
    NotFound,
    PreconditionFailed,
)


@dataclasses.dataclass
class _Stored:
    event: CalendarEvent
    version: int  # the change counter value of its last write


class FakeCalendarProvider:
    def __init__(
        self,
        calendars: list[CalendarInfo] | None = None,
        *,
        flavor: Literal["google", "caldav"] = "google",
    ) -> None:
        self.flavor = flavor
        self.calendars = calendars or [CalendarInfo(id="primary", name="Primary", primary=True)]
        self.calls: list[tuple[str, str, str]] = []
        self.closed = False
        self._events: dict[str, dict[str, _Stored]] = {c.id: {} for c in self.calendars}
        self._deletions: dict[str, list[tuple[int, str]]] = {c.id: [] for c in self.calendars}
        self._counter = 0
        self._ids = 0
        self._failures: deque[tuple[str | None, Exception]] = deque()
        self._expired_before = 0  # tokens below this raise FullResyncRequired

    # -- test controls -----------------------------------------------------------------

    def fail_next(self, error: Exception, *, method: str | None = None) -> None:
        """The next call (of `method`, or any) raises `error`, e.g. AuthRevoked(),
        RateLimited(30) or FullResyncRequired()."""
        self._failures.append((method, error))

    def expire_sync_tokens(self) -> None:
        """Every token handed out so far is rejected with FullResyncRequired (Google's 410)."""
        self._counter += 1
        self._expired_before = self._counter

    def add_foreign_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        """An event the user made themselves (no rumbo_id); never reported by list_changes."""
        return self._store(calendar_id, dataclasses.replace(event, rumbo_id=None))

    def move_event(
        self,
        calendar_id: str,
        remote_id: str,
        start: datetime | date,
        end: datetime | date,
    ) -> None:
        """Simulate the user moving or resizing the event in their calendar app."""
        stored = self._events[calendar_id][remote_id]
        self._write(calendar_id, remote_id, dataclasses.replace(stored.event, start=start, end=end))

    def remote_delete(self, calendar_id: str, remote_id: str) -> None:
        """Simulate the user deleting the event in their calendar app."""
        self._remove(calendar_id, remote_id)

    def events(self, calendar_id: str = "primary") -> list[CalendarEvent]:
        return [s.event for s in self._events[calendar_id].values()]

    def call_count(self, method: str) -> int:
        return sum(1 for call in self.calls if call[0] == method)

    # -- internals ---------------------------------------------------------------------

    def _enter(self, method: str, calendar_id: str, detail: str = "") -> None:
        self.calls.append((method, calendar_id, detail))
        if self._failures and self._failures[0][0] in (None, method):
            raise self._failures.popleft()[1]
        if calendar_id and calendar_id not in self._events:
            raise NotFound("calendar not found")

    def _store(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        if self.flavor == "caldav" and event.rumbo_id:
            remote_id = f"{event.rumbo_id}@rumbo.invalid.ics"
        else:
            self._ids += 1
            remote_id = f"evt{self._ids}"
        return self._write(calendar_id, remote_id, event)

    def _write(self, calendar_id: str, remote_id: str, event: CalendarEvent) -> CalendarEvent:
        self._counter += 1
        saved = dataclasses.replace(event, remote_id=remote_id, etag=f"etag{self._counter}")
        self._events[calendar_id][remote_id] = _Stored(saved, self._counter)
        return saved

    def _remove(self, calendar_id: str, remote_id: str) -> None:
        if self._events[calendar_id].pop(remote_id, None) is not None:
            self._counter += 1
            self._deletions[calendar_id].append((self._counter, remote_id))

    def _get(self, calendar_id: str, remote_id: str) -> _Stored:
        try:
            return self._events[calendar_id][remote_id]
        except KeyError:
            raise NotFound("event not found") from None

    # -- CalendarProvider --------------------------------------------------------------

    async def list_calendars(self) -> list[CalendarInfo]:
        self._enter("list_calendars", "")
        return sorted(self.calendars, key=lambda c: not c.primary)

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        self._enter("create_event", calendar_id, event.rumbo_id or "")
        if self.flavor == "caldav" and event.rumbo_id:
            uid = f"{event.rumbo_id}@rumbo.invalid.ics"
            if uid in self._events[calendar_id]:
                raise PreconditionFailed("event already exists")
        return self._store(calendar_id, event)

    async def update_event(
        self, calendar_id: str, remote_id: str, event: CalendarEvent, etag: str | None
    ) -> CalendarEvent:
        self._enter("update_event", calendar_id, remote_id)
        stored = self._get(calendar_id, remote_id)
        if etag is not None and etag != stored.event.etag:
            raise PreconditionFailed("etag mismatch")
        return self._write(calendar_id, remote_id, event)

    async def delete_event(self, calendar_id: str, remote_id: str, etag: str | None = None) -> None:
        self._enter("delete_event", calendar_id, remote_id)
        stored = self._events[calendar_id].get(remote_id)
        if stored is None:
            return
        if etag is not None and etag != stored.event.etag:
            raise PreconditionFailed("etag mismatch")
        self._remove(calendar_id, remote_id)

    async def get_event(self, calendar_id: str, remote_id: str) -> CalendarEvent:
        self._enter("get_event", calendar_id, remote_id)
        return self._get(calendar_id, remote_id).event

    async def find_by_rumbo_id(self, calendar_id: str, rumbo_id: str) -> CalendarEvent | None:
        self._enter("find_by_rumbo_id", calendar_id, rumbo_id)
        for stored in self._events[calendar_id].values():
            if stored.event.rumbo_id == rumbo_id:
                return stored.event
        return None

    async def list_changes(self, calendar_id: str, sync_token: str | None) -> ChangeSet:
        self._enter("list_changes", calendar_id, sync_token or "")
        if sync_token is None:
            changed = [e for e in self.events(calendar_id) if e.rumbo_id is not None]
            return ChangeSet(changed, [], str(self._counter), full=True)
        try:
            since = int(sync_token)
        except ValueError:
            raise FullResyncRequired("unknown sync token") from None
        if since < self._expired_before:
            raise FullResyncRequired("sync token expired")
        changed = [
            s.event
            for s in self._events[calendar_id].values()
            if s.version > since and s.event.rumbo_id is not None
        ]
        deleted = [rid for version, rid in self._deletions[calendar_id] if version > since]
        return ChangeSet(changed, deleted, str(self._counter))

    async def aclose(self) -> None:
        self.closed = True
