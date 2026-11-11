from dataclasses import dataclass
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


@dataclass(frozen=True)
class RoutedLeg:
    distance_m: int
    duration_s: int
    geometry: list[LonLat]  # simplified (longitude, latitude) line, first/last point kept
    # ISO 3166-1 alpha-2 codes of the countries the route passes through (sorted, unique).
    countries: tuple[str, ...] = ()


@dataclass(frozen=True)
class Unroutable:
    """No route exists between the points (e.g. across water). A result, not an error."""

    reason: str = "no_route"


class Router(Protocol):
    async def route(
        self, origin: LonLat, destination: LonLat, profile: Profile
    ) -> RoutedLeg | Unroutable:
        """Route between two (longitude, latitude) points."""
        ...
