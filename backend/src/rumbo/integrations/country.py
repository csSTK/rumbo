"""Offline country lookup for a point: ISO 3166-1 alpha-2, no network call.

Resolves the point's time zone (tzfpy polygons, already a dependency) and maps the zone to its
country via the IANA zone table. Accurate to the time-zone boundaries, which follow national
borders; open sea and the `Etc/*` zones have no country.

Known limits: one country per zone. Monaco and the Vatican have their own zones and resolve
correctly. Kosovo shares `Europe/Belgrade` with Serbia, so points inside a conservative Kosovo
bounding box return None (a wrong country is worse than none); a few southern-Serbia border
points fall in the box too and also return None.
"""

import re

from tzfpy import get_tz

from rumbo.integrations.zone_countries import ZONE_COUNTRY

UNKNOWN_COUNTRY = "ZZ"  # ISO "user-assigned": no resolvable country

# (min_lon, min_lat, max_lon, max_lat) around Kosovo; Nis (21.90, 43.32) lies outside.
_KOSOVO_BOX = (20.01, 41.85, 21.80, 43.27)

_ISO2 = re.compile(r"^[A-Za-z]{2}$")


def normalize_country(value: object) -> str | None:
    """An ISO alpha-2 code (e.g. an OSM `addr:country` tag), upper-cased, or None if malformed."""
    if isinstance(value, str) and _ISO2.match(value.strip()):
        return value.strip().upper()
    return None


def country_for_point(longitude: float, latitude: float) -> str | None:
    zone = get_tz(longitude, latitude)
    if zone == "Europe/Belgrade":
        min_lon, min_lat, max_lon, max_lat = _KOSOVO_BOX
        if min_lon <= longitude <= max_lon and min_lat <= latitude <= max_lat:
            return None
    return ZONE_COUNTRY.get(zone) if zone else None
