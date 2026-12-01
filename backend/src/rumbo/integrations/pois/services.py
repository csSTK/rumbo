"""Camper services from OSM tags (pure, no I/O). Tags are untrusted provider data.

OSM wiki pages the keys come from:
- https://wiki.openstreetmap.org/wiki/Tag:tourism=caravan_site
- https://wiki.openstreetmap.org/wiki/Tag:tourism=camp_site
- https://wiki.openstreetmap.org/wiki/Tag:amenity=sanitary_dump_station
- https://wiki.openstreetmap.org/wiki/Tag:amenity=water_point

Keys used:
- water: `drinking_water`, `water_point` (yes/no). A feature with amenity=water_point or
  amenity=drinking_water is itself water: True.
- dump_black: `sanitary_dump_station` (yes/no) and `sanitary_dump_station:black_water`
  (also `:chemical_toilet`). dump_grey: `sanitary_dump_station:grey_water`. A feature with
  amenity=sanitary_dump_station is itself a dump station: both True unless a specific key
  says no. On a site, `sanitary_dump_station=yes` alone implies dump_black only
  (the generic dump point takes cassette toilets), grey only comes from its own key.
- power: `power_supply` (yes/no); values naming a plug standard (cee, schuko, europlug,
  type2, ...) imply True, other values are unknown.
- toilets: `toilets` (yes/no). showers: `shower` (yes/no).
- fee: `fee` (yes/no); other values (e.g. donation, interval) are unknown, never guessed.
- max_stay: `maxstay`, stripped, capped at 50 chars.
- website: `website`, else `contact:website`; only http(s) URLs with a host, max 300 chars.

Values yes/true/1 map to True and no/false/0 to False (case-insensitive); anything else,
and a missing tag, gives None, never False.
"""

from collections.abc import Mapping
from typing import Any
from urllib.parse import urlsplit

from rumbo.integrations.pois.base import PoiCategory, PoiServices

SERVICE_CATEGORIES = frozenset(
    {PoiCategory.CAMPSITE, PoiCategory.OVERNIGHT_PARKING, PoiCategory.DUMP_STATION}
)
MAX_STAY_LENGTH = 50
MAX_WEBSITE_LENGTH = 300
_YES = frozenset({"yes", "true", "1"})
_NO = frozenset({"no", "false", "0"})
_POWER_PRESENT = frozenset(
    {"cee", "schuko", "europlug", "type2", "type1", "nema_5_15", "nema_14_50", "caravan_mains"}
)


def _flag(tags: Mapping[str, Any], *keys: str) -> bool | None:
    """First key with a yes/no value; unknown values are skipped."""
    for key in keys:
        value = tags.get(key)
        if value is None:
            continue
        text = str(value).strip().lower()
        if text in _YES:
            return True
        if text in _NO:
            return False
    return None


def _power(tags: Mapping[str, Any]) -> bool | None:
    flag = _flag(tags, "power_supply")
    if flag is not None:
        return flag
    value = str(tags.get("power_supply") or "").strip().lower()
    return True if value in _POWER_PRESENT else None


def _website(tags: Mapping[str, Any]) -> str | None:
    for key in ("website", "contact:website"):
        value = str(tags.get(key) or "").strip()
        if not value or len(value) > MAX_WEBSITE_LENGTH:
            continue
        if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value):
            continue
        try:
            parts = urlsplit(value)
            host = parts.hostname
        except ValueError:
            continue
        # userinfo (https://trusted.example@evil.example) is a spoofing trick, never kept
        if parts.scheme.lower() in ("http", "https") and host and "@" not in parts.netloc:
            return value
    return None


def parse_services(tags: Mapping[str, Any], category: PoiCategory) -> PoiServices | None:
    """Services of a camper-relevant POI; None for categories that carry none."""
    if category not in SERVICE_CATEGORIES:
        return None
    amenity = tags.get("amenity")
    water = _flag(tags, "drinking_water", "water_point")
    dump_black = _flag(
        tags, "sanitary_dump_station:black_water", "sanitary_dump_station:chemical_toilet"
    )
    dump_grey = _flag(tags, "sanitary_dump_station:grey_water")
    generic_dump = _flag(tags, "sanitary_dump_station")
    if amenity == "sanitary_dump_station":
        dump_black = True if dump_black is None else dump_black
        dump_grey = True if dump_grey is None else dump_grey
    elif generic_dump is not None and dump_black is None:
        dump_black = generic_dump
    if amenity in ("water_point", "drinking_water") and water is None:
        water = True
    max_stay = str(tags.get("maxstay") or "").strip()[:MAX_STAY_LENGTH] or None
    return PoiServices(
        water=water,
        dump_grey=dump_grey,
        dump_black=dump_black,
        power=_power(tags),
        toilets=_flag(tags, "toilets"),
        showers=_flag(tags, "shower"),
        fee=_flag(tags, "fee"),
        max_stay=max_stay,
        website=_website(tags),
    )
