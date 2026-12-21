"""Offline country lookup for a point: ISO 3166-1 alpha-2, no network call.

Resolves the point's time zone (tzfpy polygons, already a dependency) and maps the zone to its
country via the IANA zone table. Accurate to the time-zone boundaries, which follow national
borders; open sea and the `Etc/*` zones have no country. Monaco and the Vatican have their own
zones and resolve correctly.

Kosovo is the exception: it shares `Europe/Belgrade` with Serbia. Points in that zone inside the
Kosovo bounding box are tested against the Kosovo border polygon in `country_borders.json`
(XK), everything else in the zone stays RS (Novi Pazar, Tutin and Kursumlija included).

Border data provenance: Natural Earth 1:10m Admin 0 Countries (feature ADM0_A3 `KOS`),
https://www.naturalearthdata.com, public domain. Simplified once with Douglas-Peucker
(tolerance 0.004 degrees, about 400 m) and rounded to 3 decimals; the shipped file holds one
ring of 131 vertices (about 2 KB). Accuracy near the border is therefore a few hundred metres.
"""

import json
import re
from pathlib import Path

from tzfpy import get_tz

from rumbo.integrations.zone_countries import ZONE_COUNTRY

UNKNOWN_COUNTRY = "ZZ"  # ISO "user-assigned": no resolvable country

_BORDERS = json.loads((Path(__file__).parent / "country_borders.json").read_text("utf-8"))
# Outer rings of Kosovo as [lon, lat] vertex lists (closed).
_XK_RINGS: list[list[list[float]]] = [ring for polygon in _BORDERS["XK"] for ring in polygon]
_XK_BOX = (
    min(x for ring in _XK_RINGS for x, _ in ring),
    min(y for ring in _XK_RINGS for _, y in ring),
    max(x for ring in _XK_RINGS for x, _ in ring),
    max(y for ring in _XK_RINGS for _, y in ring),
)

_ISO2 = re.compile(r"^[A-Za-z]{2}$")


def normalize_country(value: object) -> str | None:
    """An ISO alpha-2 code (e.g. an OSM `addr:country` tag), upper-cased, or None if malformed."""
    if isinstance(value, str) and _ISO2.match(value.strip()):
        return value.strip().upper()
    return None


def known_country(code: object, point: tuple[float, float] | None = None) -> str | None:
    """The one 'is this a known country' rule: the stored code upper-cased when it is a valid
    ISO alpha-2 other than the placeholder 'ZZ', else the country of `point` (lon, lat) when given
    and it resolves, else None. Handles lower case, empty, None and malformed codes."""
    stored = normalize_country(code)
    if stored is not None and stored != UNKNOWN_COUNTRY:
        return stored
    if point is None:
        return None
    found = country_for_point(*point)
    return found if found is not None and found != UNKNOWN_COUNTRY else None


def _in_ring(longitude: float, latitude: float, ring: list[list[float]]) -> bool:
    """Even-odd ray casting; the ring may or may not repeat its first vertex."""
    inside = False
    x1, y1 = ring[-1]
    for x2, y2 in ring:
        if (y2 > latitude) != (y1 > latitude) and (
            longitude < (x1 - x2) * (latitude - y2) / (y1 - y2) + x2
        ):
            inside = not inside
        x1, y1 = x2, y2
    return inside


def _in_kosovo(longitude: float, latitude: float) -> bool:
    min_lon, min_lat, max_lon, max_lat = _XK_BOX
    if not (min_lon <= longitude <= max_lon and min_lat <= latitude <= max_lat):
        return False
    return any(_in_ring(longitude, latitude, ring) for ring in _XK_RINGS)


def country_for_point(longitude: float, latitude: float) -> str | None:
    zone = get_tz(longitude, latitude)
    if zone == "Europe/Belgrade" and _in_kosovo(longitude, latitude):
        return "XK"
    return ZONE_COUNTRY.get(zone) if zone else None
