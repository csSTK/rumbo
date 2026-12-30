"""Shared types for the chat tools: context, result, tool definition."""

import json
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.geocoding import Geocoder, PhotonAccommodationSearch
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import ToolSpec
from rumbo.integrations.pois import PoiSource
from rumbo.integrations.pois.overpass import OverpassClient
from rumbo.integrations.weather import WeatherSource
from rumbo.pois.accommodation import AccommodationCache
from rumbo.pois.service import PoiCache
from rumbo.trips.access import ROLE_RANK, TripAccess
from rumbo.trips.models import Trip


class ToolError(Exception):
    """An expected failure. The message is safe to show to the model (no internals, no ids
    from other trips)."""


@dataclass(frozen=True)
class LodgingSearch:
    """Sources behind `search_accommodation` (the same ones as GET /places/accommodation)."""

    photon: PhotonAccommodationSearch | None
    overpass: OverpassClient
    cache: AccommodationCache


@dataclass(frozen=True)
class NearbySearch:
    """Sources behind `search_nearby`: the POI cache of the places routes and a provider source
    per call that charges the user's POI limit on a real provider request."""

    source: Callable[[], PoiSource]
    cache: PoiCache


@dataclass
class ToolContext:
    """Everything a tool may touch. Tools never take a trip id from the model: the trip is
    fixed here, so a tool cannot reach another trip."""

    db: AsyncSession
    access: TripAccess
    geocoder: Geocoder
    # Place ids the model may put into a proposal besides the ones already used in the trip:
    # filled by `search_places`; the orchestrator may seed it for later turns.
    known_place_ids: set[uuid.UUID] = field(default_factory=set)
    # None: lodging search is not wired (the tool answers "unavailable").
    lodging_search: LodgingSearch | None = None
    # None: place search by type is not wired (the tool answers "unavailable").
    poi_search: NearbySearch | None = None
    locale: str = "en"
    # What the user has open in the app (validated against the trip); anchors the place search.
    view_day_id: uuid.UUID | None = None
    view_stop_id: uuid.UUID | None = None
    # None: weather is not wired (get_weather answers "unavailable").
    weather: WeatherSource | None = None
    # Travel search (`search_travel`): the user's metered client for the sub-call (None: links
    # only), the user's switch, and how many web sub-calls this turn has used.
    search_client: LlmClient | None = None
    web_search_enabled: bool = False
    web_searches_used: int = 0

    @property
    def trip(self) -> Trip:
        return self.access.trip

    @property
    def role(self) -> str:
        return self.access.role


@dataclass(frozen=True)
class ToolResult:
    """Answer for one tool call. `content` goes back to the model (compact JSON or a short
    error text); `proposal` is set only by `propose_changes` and is stored on the assistant
    message for the user to confirm. Nothing is written by the tools."""

    content: str
    is_error: bool = False
    proposal: dict[str, Any] | None = None


@dataclass(frozen=True)
class Output:
    data: Any
    proposal: dict[str, Any] | None = None


def compact(data: Any) -> str:
    """Compact JSON for the model: no nulls in objects, no whitespace."""

    def strip(value: Any) -> Any:
        if isinstance(value, dict):
            return {k: strip(v) for k, v in value.items() if v is not None}
        if isinstance(value, list):
            return [strip(v) for v in value]
        return value

    return json.dumps(strip(data), separators=(",", ":"), ensure_ascii=False, default=str)


Handler = Callable[[ToolContext, Any], Awaitable[Output]]


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    args: type[BaseModel]
    handler: Handler
    min_role: str  # "viewer" = read tool, "editor" = proposal tool

    def allowed_for(self, role: str) -> bool:
        return ROLE_RANK.get(role, -1) >= ROLE_RANK[self.min_role]

    def spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            description=self.description,
            input_schema=inline_refs(self.args.model_json_schema()),
        )


def inline_refs(schema: dict[str, Any]) -> dict[str, Any]:
    """Resolve local `$ref`s and drop `$defs`/`discriminator`, so every provider accepts it."""
    defs = schema.get("$defs", {})

    def walk(node: Any) -> Any:
        if isinstance(node, dict):
            if "$ref" in node:
                return walk(defs[node["$ref"].rsplit("/", 1)[-1]])
            return {
                k: walk(v) for k, v in node.items() if k not in ("$defs", "discriminator", "title")
            }
        if isinstance(node, list):
            return [walk(v) for v in node]
        return node

    result: dict[str, Any] = walk(schema)
    return result
