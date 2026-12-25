"""Live train status: provider-neutral query, results and the source interface.

A source never raises for provider problems: every outcome is one of the `TransportResult`
kinds, so the polling job can branch on it (back off on `TransportRateLimited`, stop on
`TransportNotFound`, ...). Nothing here sleeps; backing off is the caller's job.
"""

import re
from dataclasses import dataclass
from datetime import date, datetime
from typing import Literal, Protocol

Provider = Literal["db", "sbb"]
TrainState = Literal[
    "scheduled", "on_time", "delayed", "cancelled", "departed", "arrived", "diverted", "unknown"
]

# From this many minutes late a train counts as "delayed" (below: "on_time" once realtime
# data exists). `delay_minutes` is always reported as is.
DELAY_THRESHOLD_MINUTES = 5


@dataclass(frozen=True)
class TrainQuery:
    """Which train to look up. Station ids are optional EVA (DB) / UIC (SBB) numbers."""

    train_number: str  # "ICE 578", "IC 1234" or just "578"
    service_date: date
    origin_name: str
    destination_name: str
    origin_id: str | None = None
    destination_id: str | None = None
    # Optional timetable hints (from the booking). With a departure hint the provider reads
    # one timetable hour instead of scanning the day; with an arrival hint the arrival side
    # can be derived where the provider needs the destination's board.
    scheduled_departure: datetime | None = None
    scheduled_arrival: datetime | None = None


@dataclass(frozen=True)
class TransportStatus:
    """Status of one train. Anything the provider did not tell us is None."""

    provider: Provider
    status: TrainState
    scheduled_departure: datetime | None = None
    expected_departure: datetime | None = None
    scheduled_arrival: datetime | None = None
    expected_arrival: datetime | None = None
    departure_platform: str | None = None
    arrival_platform: str | None = None
    # True when the provider reports a platform different from the planned one.
    platform_changed: bool = False
    # Same, for the departure platform only (the platform alert depends on it).
    departure_platform_changed: bool = False
    delay_minutes: int | None = None


@dataclass(frozen=True)
class TransportOff:
    """The provider is not configured (keys missing). A result, not an error."""

    provider: Provider


@dataclass(frozen=True)
class TransportRateLimited:
    """HTTP 429. `retry_after_s` is the provider's Retry-After (clamped), if it sent one."""

    provider: Provider
    retry_after_s: int | None = None


@dataclass(frozen=True)
class TransportNotFound:
    """The provider has no such train (or station) on that day."""

    provider: Provider
    reason: str = "unknown_train"


@dataclass(frozen=True)
class TransportFailure:
    """Upstream trouble: auth, timeout, 5xx, malformed or oversized response."""

    provider: Provider
    reason: str


TransportResult = (
    TransportStatus | TransportOff | TransportRateLimited | TransportNotFound | TransportFailure
)


class TransportStatusSource(Protocol):
    provider: Provider
    configured: bool

    async def fetch(self, query: TrainQuery) -> TransportResult:
        """Look up the live status of one train."""
        ...


class StopFetch(Exception):  # noqa: N818
    """Internal short-circuit carrying a non-status result out of nested helpers."""

    def __init__(self, result: TransportResult) -> None:
        super().__init__(type(result).__name__)
        self.result = result


_TRAIN_RE = re.compile(r"^\s*([A-Za-z]*)\s*0*(\d{1,6})\s*$")


def split_train_number(value: str) -> tuple[str | None, str] | None:
    """ "ICE 578" -> ("ICE", "578"); "578" -> (None, "578"); junk -> None."""
    m = _TRAIN_RE.match(value)
    if m is None:
        return None
    return (m.group(1).upper() or None, m.group(2))


def parse_retry_after(value: str | None) -> int | None:
    """Retry-After as seconds (delta form only), clamped to 0..3600; None when absent/odd."""
    if value is None:
        return None
    try:
        seconds = int(value.strip())
    except ValueError:
        return None
    return max(0, min(seconds, 3600))


def derive_state(
    *,
    cancelled: bool,
    diverted: bool,
    realtime: bool,
    delay_minutes: int | None,
    expected_departure: datetime | None,
    expected_arrival: datetime | None,
    now: datetime,
) -> TrainState:
    """Priority: cancelled, diverted, arrived, departed, delayed, on_time, scheduled."""
    if cancelled:
        return "cancelled"
    if diverted:
        return "diverted"
    if expected_arrival is not None and now >= expected_arrival:
        return "arrived"
    if expected_departure is not None and now >= expected_departure:
        return "departed"
    if not realtime:
        return "scheduled"
    if delay_minutes is not None and delay_minutes >= DELAY_THRESHOLD_MINUTES:
        return "delayed"
    return "on_time"
