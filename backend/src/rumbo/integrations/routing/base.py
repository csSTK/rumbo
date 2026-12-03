from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol

Profile = Literal["car", "camper", "ev", "motorbike", "foot"]
LonLat = tuple[float, float]


class RoutingError(Exception):
    """Routing failed upstream (HTTP 502). The message never contains the provider key or URL."""

    http_status = 502


class RoutingNotConfiguredError(RoutingError):
    http_status = 503


class RoutingQuotaError(RoutingError):
    """The provider's rate limit or quota is exhausted."""

    http_status = 429

    def __init__(self, message: str = "", retry_after: int | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after  # seconds, from the provider's Retry-After when present


class RoutingDailyLimitError(RoutingQuotaError):
    """The operator's daily cap on routing requests for the whole instance is reached."""


@dataclass(frozen=True)
class VehicleDimensions:
    """Vehicle size for restriction-aware routing; every field optional (None = not set)."""

    height_m: float | None = None
    width_m: float | None = None
    length_m: float | None = None
    weight_t: float | None = None


@dataclass(frozen=True)
class RoutedLeg:
    distance_m: int
    duration_s: int
    geometry: list[LonLat]  # simplified (longitude, latitude) line, first/last point kept
    # ISO 3166-1 alpha-2 codes of the countries the route passes through (sorted, unique).
    countries: tuple[str, ...] = ()
    # Metres on unpaved surfaces (gravel, dirt, sand, grass...); None = unknown.
    unpaved_m: int | None = None
    # A ferry crossing on the route; None = unknown.
    has_ferry: bool | None = None


@dataclass(frozen=True)
class Unroutable:
    """No route exists between the points (e.g. across water). A result, not an error."""

    reason: str = "no_route"


class Router(Protocol):
    async def route(
        self,
        origin: LonLat,
        destination: LonLat,
        profile: Profile,
        *,
        dimensions: VehicleDimensions | None = None,
    ) -> RoutedLeg | Unroutable:
        """Route between two (longitude, latitude) points.

        `dimensions` only restricts the camper profile; other profiles ignore it.
        """
        ...


# ORS free-tier matrix limit is 3500 cells per request; 26 points stay well below it.
MAX_MATRIX_POINTS = 26


class MatrixRouter(Protocol):
    async def matrix(self, points: Sequence[LonLat], profile: Profile) -> list[list[float | None]]:
        """Travel durations in seconds between all pairs of (longitude, latitude) points.

        `result[i][j]` is the time from point i to point j, None when unreachable.
        """
        ...


TransitMode = Literal["bus", "tram", "subway", "rail", "ferry", "other"]


@dataclass(frozen=True)
class TransitPart:
    """One walking or public-transport section of a transit plan."""

    mode: Literal["walk", "transit"]
    from_name: str | None
    to_name: str | None
    departure: datetime  # aware
    arrival: datetime  # aware
    duration_s: int
    distance_m: int | None = None
    # Transit parts only:
    line_short_name: str | None = None
    line_name: str | None = None
    transit_mode: TransitMode | None = None
    headsign: str | None = None


@dataclass(frozen=True)
class TransitPlan:
    departure: datetime  # aware
    arrival: datetime  # aware
    duration_s: int
    transfers: int
    parts: tuple[TransitPart, ...]


class TransitRouter(Protocol):
    async def plan(
        self, origin: LonLat, destination: LonLat, depart_at: datetime
    ) -> TransitPlan | Unroutable:
        """Plan a public-transport trip between two (longitude, latitude) points."""
        ...
