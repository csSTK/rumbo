"""MOTIS 2 (Transitous) public-transport planner.

Pinned to the versioned `GET /api/v1/plan` endpoint (fromPlace/toPlace as "lat,lon", `time` as
ISO 8601; response `itineraries[].legs[]`). The upstream JSON is untrusted: it is validated with
a Pydantic model, and neither the URL nor the body ever reaches an error message or a log.
"""

import asyncio
import logging
from datetime import UTC, datetime
from importlib import metadata
from typing import Annotated

import httpx
from fastapi import Depends
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
)

from rumbo.config import Settings, get_settings
from rumbo.integrations.routing.base import (
    LonLat,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    TransitMode,
    TransitPart,
    TransitPlan,
    Unroutable,
)

logger = logging.getLogger(__name__)
logging.getLogger("httpx").setLevel(logging.WARNING)

PLAN_PATH = "/api/v1/plan"
DEFAULT_URL = "https://api.transitous.org"

_TRANSIT_MODES: dict[str, TransitMode] = {
    "BUS": "bus",
    "COACH": "bus",
    "TROLLEYBUS": "bus",
    "TRAM": "tram",
    "SUBWAY": "subway",
    "METRO": "subway",
    "RAIL": "rail",
    "REGIONAL_RAIL": "rail",
    "REGIONAL_FAST_RAIL": "rail",
    "SUBURBAN": "rail",
    "HIGHSPEED_RAIL": "rail",
    "LONG_DISTANCE": "rail",
    "NIGHT_RAIL": "rail",
    "FERRY": "ferry",
}
# Access/egress modes of the street router: all walked as far as Rumbo is concerned.
_WALK_MODES = {"WALK"}


MAX_BYTES = 2 * 1024 * 1024
_Name = Annotated[str, StringConstraints(max_length=300)]
_Seconds = Annotated[float, Field(ge=0, le=10**7, allow_inf_nan=False)]
_Metres = Annotated[float, Field(ge=0, le=10**8, allow_inf_nan=False)]


class _Place(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: _Name | None = None


class _Leg(BaseModel):
    model_config = ConfigDict(extra="ignore")
    mode: str
    from_: _Place = Field(alias="from")
    to: _Place
    startTime: AwareDatetime  # noqa: N815
    endTime: AwareDatetime  # noqa: N815
    duration: _Seconds
    distance: _Metres | None = None
    routeShortName: _Name | None = None  # noqa: N815
    routeLongName: _Name | None = None  # noqa: N815
    headsign: _Name | None = None


class _Itinerary(BaseModel):
    model_config = ConfigDict(extra="ignore")
    startTime: AwareDatetime  # noqa: N815
    endTime: AwareDatetime  # noqa: N815
    duration: _Seconds
    transfers: int = Field(default=0, ge=0, le=100)
    legs: list[_Leg] = Field(max_length=100)


class _Response(BaseModel):
    model_config = ConfigDict(extra="ignore")
    itineraries: list[_Itinerary] = Field(max_length=50)


def _user_agent(contact: str) -> str:
    try:
        version = metadata.version("rumbo")
    except metadata.PackageNotFoundError:
        version = "0"
    return f"Rumbo/{version} ({contact})"


class MotisTransitRouter:
    def __init__(
        self,
        base_url: str = DEFAULT_URL,
        contact: str | None = None,
        *,
        timeout: float = 10,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._contact = contact
        self._timeout = timeout
        self._transport = transport

    def __repr__(self) -> str:
        return "MotisTransitRouter()"

    async def plan(
        self, origin: LonLat, destination: LonLat, depart_at: datetime
    ) -> TransitPlan | Unroutable:
        if not self._contact:
            raise RoutingNotConfiguredError("Transit planning is not configured")
        if depart_at.tzinfo is None:
            raise ValueError("depart_at must be timezone-aware")
        params = {
            "fromPlace": f"{origin[1]},{origin[0]}",
            "toPlace": f"{destination[1]},{destination[0]}",
            "time": depart_at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "arriveBy": "false",
        }
        headers = {"User-Agent": _user_agent(self._contact)}
        try:
            # httpx timeouts apply per read: bound the whole request (connect and body).
            async with asyncio.timeout(self._timeout):
                status, retry_after, body = await self._fetch(params, headers)
        except TimeoutError:
            logger.warning("Transit request failed: deadline exceeded")
            raise RoutingError("Transit provider unavailable") from None
        except httpx.HTTPError as exc:
            # Request errors can carry the URL: log only the type.
            logger.warning("Transit request failed: %s", type(exc).__name__)
            raise RoutingError("Transit provider unavailable") from None
        if status == httpx.codes.TOO_MANY_REQUESTS:
            raise RoutingQuotaError("Transit quota exceeded", retry_after=retry_after)
        if status != httpx.codes.OK:
            logger.warning("Transit provider returned status %s", status)
            raise RoutingError("Transit provider unavailable")
        return _parse(body)

    async def _fetch(
        self, params: dict[str, str], headers: dict[str, str]
    ) -> tuple[int, int | None, bytes]:
        async with httpx.AsyncClient(transport=self._transport, timeout=self._timeout) as c:
            async with c.stream(
                "GET", f"{self._base_url}{PLAN_PATH}", params=params, headers=headers
            ) as response:
                status, retry_after = response.status_code, _retry_after(response)
                if status != httpx.codes.OK:
                    return status, retry_after, b""
                chunks: list[bytes] = []
                size = 0
                async for chunk in response.aiter_bytes():
                    size += len(chunk)
                    if size > MAX_BYTES:
                        logger.warning("Transit response too large")
                        raise RoutingError("Transit provider returned an invalid response")
                    chunks.append(chunk)
                return status, retry_after, b"".join(chunks)


def _retry_after(response: httpx.Response) -> int | None:
    value = response.headers.get("Retry-After", "").strip()
    return (
        int(value)
        if len(value) <= 9 and value.isascii() and value.isdigit() and int(value) < 86400 * 7
        else None
    )


def _parse(body: bytes) -> TransitPlan | Unroutable:
    try:
        parsed = _Response.model_validate_json(body)
    except ValidationError, ValueError:
        raise RoutingError("Transit provider returned an invalid response") from None
    for itinerary in parsed.itineraries:
        if itinerary.legs:
            return _plan(itinerary)
    return Unroutable()


def _plan(itinerary: _Itinerary) -> TransitPlan:
    parts = tuple(_part(leg) for leg in itinerary.legs)
    return TransitPlan(
        departure=itinerary.startTime,
        arrival=itinerary.endTime,
        duration_s=round(itinerary.duration),
        transfers=max(itinerary.transfers, 0),
        parts=parts,
    )


def _part(leg: _Leg) -> TransitPart:
    common = {
        "from_name": leg.from_.name,
        "to_name": leg.to.name,
        "departure": leg.startTime,
        "arrival": leg.endTime,
        "duration_s": round(leg.duration),
        "distance_m": round(leg.distance) if leg.distance is not None else None,
    }
    if leg.mode in _WALK_MODES:
        return TransitPart(mode="walk", **common)  # type: ignore[arg-type]
    return TransitPart(
        mode="transit",
        line_short_name=leg.routeShortName,
        line_name=leg.routeLongName,
        transit_mode=_TRANSIT_MODES.get(leg.mode, "other"),
        headsign=leg.headsign,
        **common,  # type: ignore[arg-type]
    )


def get_transit_router(settings: Annotated[Settings, Depends(get_settings)]) -> MotisTransitRouter:
    """FastAPI dependency (override in tests). Without TRANSIT_CONTACT it raises."""
    if not settings.transit_contact:
        raise RoutingNotConfiguredError("Transit planning is not configured")
    return MotisTransitRouter(
        settings.transit_url, settings.transit_contact, timeout=settings.transit_timeout
    )
