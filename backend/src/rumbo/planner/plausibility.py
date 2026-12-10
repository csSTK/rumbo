"""Pure plausibility check for a place the geocoder picked for an AI-named hint (no DB, no I/O).

A hint like "Cafe Central" can resolve to a namesake on the other side of the world. The check
flags a pick as `too_far` (far from the destination or the previous accepted place) or
`name_mismatch` (the result shares no word with the hint) and returns the other results of the
same geocoder answer as alternatives, so the user can re-pick.
"""

import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal

from rumbo.common.geo import haversine_m
from rumbo.integrations.geocoding.base import BBox, GeocodedPlace

CheckReason = Literal["too_far", "name_mismatch"]

CITY_TRIP_MAX_OUTSIDE_KM = 30
JOURNEY_MAX_FROM_PREVIOUS_KM = 800
MAX_ALTERNATIVES = 5
MIN_TOKEN_LENGTH = 3


@dataclass(frozen=True)
class Destination:
    longitude: float
    latitude: float
    bbox: BBox | None = None


@dataclass(frozen=True)
class PlaceCheck:
    needs_check: bool
    reason: CheckReason | None = None
    # Other results of the same answer (never the chosen place), at most MAX_ALTERNATIVES.
    alternatives: list[GeocodedPlace] = field(default_factory=list)


def _fold(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", unicodedata.normalize("NFKC", text).casefold())
    return "".join(c for c in decomposed if not unicodedata.combining(c))


def _tokens(text: str) -> list[str]:
    words = "".join(c if c.isalnum() else " " for c in _fold(text)).split()
    return [w for w in words if len(w) >= MIN_TOKEN_LENGTH]


def name_matches(hint: str, result_name: str) -> bool:
    """True when some hint token (>= 3 chars after folding) occurs in the result name. A hint
    without such a token cannot be judged and counts as matching."""
    tokens = _tokens(hint)
    if not tokens:
        return True
    folded = _fold(result_name)
    return any(t in folded for t in tokens)


def distance_to_bbox_km(lon: float, lat: float, bbox: BBox) -> float:
    """Km from the point to the box (0 inside); handles boxes crossing the antimeridian."""
    min_lon, min_lat, max_lon, max_lat = bbox
    clamped_lat = min(max(lat, min_lat), max_lat)
    if min_lon <= max_lon:
        inside = min_lon <= lon <= max_lon
        clamped_lon = min(max(lon, min_lon), max_lon)
    else:
        inside = lon >= min_lon or lon <= max_lon
        clamped_lon = lon
        if not inside:
            to_min = (min_lon - lon) % 360
            to_max = (lon - max_lon) % 360
            clamped_lon = min_lon if to_min <= to_max else max_lon
    if inside:
        clamped_lon = lon
    return haversine_m((lon, lat), (clamped_lon, clamped_lat)) / 1000


def _too_far(
    place: GeocodedPlace,
    travel_style: str,
    destination: Destination | None,
    previous: tuple[float, float] | None,
) -> bool:
    here = (place.longitude, place.latitude)
    if travel_style == "city_trip":
        if destination is None:
            return False
        if destination.bbox is not None:
            km = distance_to_bbox_km(place.longitude, place.latitude, destination.bbox)
        else:
            km = haversine_m(here, (destination.longitude, destination.latitude)) / 1000
        return km > CITY_TRIP_MAX_OUTSIDE_KM
    anchor = previous
    if anchor is None and destination is not None:
        anchor = (destination.longitude, destination.latitude)
    if anchor is None:
        return False
    return haversine_m(here, anchor) / 1000 > JOURNEY_MAX_FROM_PREVIOUS_KM


def check_place(
    hint: str,
    chosen: GeocodedPlace,
    others: Sequence[GeocodedPlace],
    *,
    travel_style: str,
    destination: Destination | None,
    previous: tuple[float, float] | None = None,
) -> PlaceCheck:
    """`others`: more results of the same geocoder answer; `previous`: (lon, lat) of the previous
    accepted place (road trip / backpacking; the first place is measured against the
    destination). Distance wins over name when both apply."""
    reason: CheckReason | None = None
    if _too_far(chosen, travel_style, destination, previous):
        reason = "too_far"
    elif not name_matches(hint, chosen.name):
        reason = "name_mismatch"
    if reason is None:
        return PlaceCheck(needs_check=False)
    alternatives = [
        o
        for o in others
        if o.external_ref != chosen.external_ref
        and (o.longitude, o.latitude) != (chosen.longitude, chosen.latitude)
    ][:MAX_ALTERNATIVES]
    return PlaceCheck(needs_check=True, reason=reason, alternatives=alternatives)
