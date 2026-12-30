"""Provider-neutral calendar interface used by calendar sync (push, pull, mapping).

Time model: an event is either all-day (`start` and `end` are `date`s, `end` EXCLUSIVE, as in
iCalendar and Google) or timed (`start` and `end` are timezone-aware `datetime`s). `tz` is the
IANA zone name the event was written in (its start zone); `end_tz` is the zone of the end when
it differs (a flight lands in another zone), else `end_tz` is None and means `tz`.

Error messages are generic and never carry tokens, passwords, URLs or response bodies.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Protocol


class CalendarError(Exception):
    """Base class: a calendar provider call failed. Messages are safe to log."""


class AuthRevoked(CalendarError):
    """The account's access was revoked or the credentials no longer work (reconnect needed)."""


class RateLimited(CalendarError):
    """The provider throttled us. `retry_after` is seconds when the provider said so."""

    def __init__(self, retry_after: float | None = None) -> None:
        super().__init__("calendar provider rate limit")
        self.retry_after = retry_after


class Forbidden(CalendarError):
    """The provider refused the call for this account (403): e.g. a read-only calendar."""


class NotFound(CalendarError):
    """The calendar or event does not exist (any more)."""


class PreconditionFailed(CalendarError):
    """The etag no longer matches (the event changed remotely) or the event already exists."""


class FullResyncRequired(CalendarError):
    """The sync token is no longer valid: call `list_changes` again with `sync_token=None`."""


class CalendarUnavailable(CalendarError):
    """Network failure, timeout or a 5xx answer; retry later."""


@dataclass(frozen=True)
class CalendarInfo:
    id: str
    name: str
    primary: bool = False
    writable: bool = True
    timezone: str | None = None


@dataclass(frozen=True)
class CalendarEvent:
    """One event as Rumbo writes it and as the provider returns it.

    `rumbo_id` is Rumbo's stable subject id (`<kind>:<id>`); the provider stores it in a private
    property (Google `extendedProperties.private`, CalDAV `X-RUMBO-ID`). Events the user made
    themselves have `rumbo_id=None`. `remote_id` and `etag` are set by the provider on returned
    events and ignored on input.
    """

    title: str
    start: datetime | date
    end: datetime | date
    rumbo_id: str | None = None
    description: str | None = None
    location: str | None = None
    tz: str | None = None
    end_tz: str | None = None
    remote_id: str | None = field(default=None, compare=False)
    etag: str | None = field(default=None, compare=False)

    def __post_init__(self) -> None:
        timed = isinstance(self.start, datetime)
        if timed != isinstance(self.end, datetime):
            raise ValueError("start and end must both be dates or both be datetimes")
        if timed:
            if self.start.tzinfo is None or self.end.tzinfo is None:  # type: ignore[union-attr]
                raise ValueError("timed events need timezone-aware datetimes")
        elif self.end <= self.start:
            raise ValueError("an all-day event ends after it starts (end is exclusive)")

    @property
    def all_day(self) -> bool:
        return not isinstance(self.start, datetime)


@dataclass(frozen=True)
class ChangeSet:
    """Result of `list_changes`.

    `changed` holds created or modified events that carry a `rumbo_id` (foreign events are not
    reported). `deleted` holds remote ids of removed events (only those of an incremental
    listing). With `full=True` (sync_token was None) `changed` lists every Rumbo event and
    `deleted` is empty: deletions are found by diffing against the stored map.
    `next_token` is opaque; store it and pass it to the next call.
    """

    changed: list[CalendarEvent]
    deleted: list[str]
    next_token: str | None
    full: bool = False


class CalendarProvider(Protocol):
    async def list_calendars(self) -> list[CalendarInfo]:
        """Calendars of the account the user can write to or read, primary first."""
        ...

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        """Create the event; returns it with `remote_id` and `etag`. A CalDAV create of an
        existing UID raises PreconditionFailed (If-None-Match)."""
        ...

    async def update_event(
        self, calendar_id: str, remote_id: str, event: CalendarEvent, etag: str | None
    ) -> CalendarEvent:
        """Update with If-Match `etag` (None = unconditional). A stale etag raises
        PreconditionFailed; a missing event raises NotFound (CalDAV servers may answer a missing
        resource with PreconditionFailed too, so push handles both by re-fetching). Returns the
        new etag."""
        ...

    async def delete_event(self, calendar_id: str, remote_id: str, etag: str | None = None) -> None:
        """Delete with If-Match `etag` (None = unconditional). An event that is already gone
        is not an error."""
        ...

    async def get_event(self, calendar_id: str, remote_id: str) -> CalendarEvent:
        """The current remote event (for overwriting after a 412); NotFound when gone."""
        ...

    async def find_by_rumbo_id(self, calendar_id: str, rumbo_id: str) -> CalendarEvent | None:
        """The live event carrying this `rumbo_id`, or None (idempotent create on retry)."""
        ...

    async def list_changes(self, calendar_id: str, sync_token: str | None) -> ChangeSet:
        """Changes since `sync_token`; None lists everything (`full=True`). An expired token
        raises FullResyncRequired."""
        ...

    async def aclose(self) -> None: ...
