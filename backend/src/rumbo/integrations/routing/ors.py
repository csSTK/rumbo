import logging
import math
from collections.abc import Sequence
from typing import Annotated, Any

import httpx
from fastapi import Depends

from rumbo.config import DEFAULT_ORS_URL, Settings, get_settings
from rumbo.integrations.daily_cap import DAILY_RETRY_AFTER, DailyCap, shared_cap
from rumbo.integrations.routing.base import (
    MAX_MATRIX_POINTS,
    LonLat,
    Profile,
    RoutedLeg,
    RoutingDailyLimitError,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    Unroutable,
    VehicleDimensions,
)
from rumbo.integrations.routing.simplify import simplify_line

logger = logging.getLogger(__name__)
# Defensive: httpx logs request URLs at INFO. The key travels in a header, but stay quiet anyway.
logging.getLogger("httpx").setLevel(logging.WARNING)

# ORS has no motorbike profile; EV range/charging is handled in feasibility, not by routing.
ORS_PROFILES: dict[str, str] = {
    "car": "driving-car",
    "camper": "driving-hgv",
    "ev": "driving-car",
    "motorbike": "driving-car",
    "foot": "foot-walking",
}
# ORS error codes for "no route": 2009 route not found, 2010 no routable point near coordinate.
_UNROUTABLE_CODES = {2009, 2010}
# ORS `countryinfo` returns its own numeric country ids, not ISO codes. Source of truth:
# GIScience/openrouteservice docs, docs/technical-details/country-list.md (country_id -> name:en).
# Only European countries (plus Turkey, Cyprus, Russia and the Vatican) are mapped; ids for
# territories, disputed areas and combined entries (e.g. 75 "Germany - Belgium", 141
# "Netherlands - Belgium") and unknown ids are dropped, so they never produce a country.
ORS_COUNTRY_IDS: dict[int, str] = {
    2: "AL",  # Albania
    4: "AD",  # Andorra
    11: "AT",  # Austria
    16: "BY",  # Belarus
    17: "BE",  # Belgium
    23: "BA",  # Bosnia and Herzegovina
    30: "BG",  # Bulgaria
    49: "HR",  # Croatia
    51: "CY",  # Cyprus
    52: "CZ",  # Czech Republic
    53: "DK",  # Denmark
    63: "EE",  # Estonia
    69: "FI",  # Finland
    70: "FR",  # France
    74: "DE",  # Germany
    78: "GR",  # Greece
    88: "HU",  # Hungary
    89: "IS",  # Iceland
    94: "IE",  # Ireland
    97: "IT",  # Italy
    106: "XK",  # Kosovo
    110: "LV",  # Latvia
    115: "LI",  # Liechtenstein
    116: "LT",  # Lithuania
    117: "LU",  # Luxembourg
    118: "MK",  # Macedonia
    124: "MT",  # Malta
    129: "MD",  # Moldova
    130: "MC",  # Monaco
    132: "ME",  # Montenegro
    148: "NO",  # Norway
    159: "PL",  # Poland
    160: "PT",  # Portugal
    162: "RO",  # Romania
    163: "RU",  # Russian Federation
    171: "SM",  # San Marino
    175: "RS",  # Serbia
    179: "SK",  # Slovakia
    180: "SI",  # Slovenia
    187: "ES",  # Spain
    192: "SE",  # Sweden
    193: "CH",  # Switzerland
    200: "NL",  # The Netherlands
    206: "TR",  # Turkey
    211: "UA",  # Ukraine
    213: "GB",  # United Kingdom
    218: "VA",  # Vatican City
}
# ORS `surface` ids that count as unpaved: unpaved, compacted gravel, fine gravel, gravel, dirt,
# ground, ice, sand, woodchips, grass.
ORS_UNPAVED_SURFACES = frozenset({2, 8, 9, 10, 11, 12, 13, 15, 16, 17})
ORS_WAYTYPE_FERRY = 9
ORS_WAYCATEGORY_FERRY = 4  # waycategory is a bit field
_DRIVING_EXTRA_INFO = ("countryinfo", "surface", "waytype", "waycategory")
# Geometry is only drawn on a map and stored for offline use: 100 m is invisible at trip zoom.
SIMPLIFY_TOLERANCE_M = 100.0


class OrsRouter:
    """OpenRouteService directions. The key is only sent upstream (header); never logged."""

    def __init__(
        self,
        api_key: str | None,
        *,
        base_url: str = DEFAULT_ORS_URL,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: float = 20,
        daily_cap: DailyCap | None = None,
        matrix_daily_cap: DailyCap | None = None,
    ) -> None:
        self._daily_cap = daily_cap or DailyCap(2**31)
        self._matrix_daily_cap = matrix_daily_cap or DailyCap(2**31)
        self._api_key = api_key
        self._base_url = base_url.rstrip("/")
        self._transport = transport
        self._timeout = timeout

    def __repr__(self) -> str:
        return "OrsRouter()"

    async def route(
        self,
        origin: LonLat,
        destination: LonLat,
        profile: Profile,
        *,
        dimensions: VehicleDimensions | None = None,
    ) -> RoutedLeg | Unroutable:
        if not self._api_key:
            raise RoutingNotConfiguredError("Routing is not configured")
        if not self._daily_cap.take():
            raise RoutingDailyLimitError(
                "Routing daily limit reached", retry_after=DAILY_RETRY_AFTER
            )
        url = f"{self._base_url}/v2/directions/{ORS_PROFILES[profile]}/geojson"
        body: dict[str, Any] = {"coordinates": [list(origin), list(destination)]}
        if profile != "foot":  # countries feed toll lookup; walking has no tolls, ferries, tracks
            body["extra_info"] = list(_DRIVING_EXTRA_INFO)
        if profile == "camper" and dimensions is not None:
            restrictions = _restrictions(dimensions)
            if restrictions:
                body["options"] = {"profile_params": {"restrictions": restrictions}}
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=self._timeout) as c:
                response = await c.post(url, json=body, headers={"Authorization": self._api_key})
        except httpx.HTTPError as exc:
            # Request errors can carry the URL: log only the type.
            logger.warning("ORS request failed: %s", type(exc).__name__)
            raise RoutingError("Routing provider unavailable") from None
        if response.status_code == httpx.codes.TOO_MANY_REQUESTS:
            raise RoutingQuotaError("Routing quota exceeded")
        if response.status_code != httpx.codes.OK:
            if _error_code(response) in _UNROUTABLE_CODES:
                return Unroutable()
            logger.warning("ORS returned status %s", response.status_code)
            raise RoutingError("Routing provider unavailable")
        return _parse(response, with_extras=profile != "foot")

    async def matrix(self, points: Sequence[LonLat], profile: Profile) -> list[list[float | None]]:
        """Durations in seconds between all pairs of points (None = unreachable)."""
        if not self._api_key:
            raise RoutingNotConfiguredError("Routing is not configured")
        if len(points) > MAX_MATRIX_POINTS:
            raise RoutingError("Too many points for a travel-time matrix")
        if not self._matrix_daily_cap.take():
            raise RoutingDailyLimitError(
                "Routing daily limit reached", retry_after=DAILY_RETRY_AFTER
            )
        url = f"{self._base_url}/v2/matrix/{ORS_PROFILES[profile]}"
        body: dict[str, Any] = {"locations": [list(p) for p in points], "metrics": ["duration"]}
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=self._timeout) as c:
                response = await c.post(url, json=body, headers={"Authorization": self._api_key})
        except httpx.HTTPError as exc:
            logger.warning("ORS request failed: %s", type(exc).__name__)
            raise RoutingError("Routing provider unavailable") from None
        if response.status_code == httpx.codes.TOO_MANY_REQUESTS:
            raise RoutingQuotaError("Routing quota exceeded", retry_after=_retry_after(response))
        if response.status_code != httpx.codes.OK:
            logger.warning("ORS returned status %s", response.status_code)
            raise RoutingError("Routing provider unavailable")
        return _parse_matrix(response, len(points))


def _retry_after(response: httpx.Response) -> int | None:
    value = response.headers.get("Retry-After", "").strip()
    return (
        int(value)
        if len(value) <= 9 and value.isascii() and value.isdigit() and int(value) < 86400 * 7
        else None
    )


def _parse_matrix(response: httpx.Response, size: int) -> list[list[float | None]]:
    """Untrusted provider data: must be a size x size grid of non-negative numbers or null."""
    try:
        rows = response.json()["durations"]
        if not isinstance(rows, list) or len(rows) != size:
            raise ValueError
        result: list[list[float | None]] = []
        for row in rows:
            if not isinstance(row, list) or len(row) != size:
                raise ValueError
            out: list[float | None] = []
            for v in row:
                if v is None:
                    out.append(None)
                elif isinstance(v, int | float) and not isinstance(v, bool):
                    if not math.isfinite(v) or v < 0:
                        raise ValueError
                    out.append(float(v))
                else:
                    raise ValueError
            result.append(out)
    except ValueError, KeyError, TypeError:
        raise RoutingError("Routing provider returned an invalid response") from None
    return result


def _error_code(response: httpx.Response) -> int | None:
    try:
        code = response.json()["error"]["code"]
    except ValueError, KeyError, TypeError:
        return None
    return code if isinstance(code, int) else None


def _restrictions(dims: VehicleDimensions) -> dict[str, float]:
    """ORS `restrictions` (metres, tonnes) with only the dimensions that are set."""
    pairs = (
        ("height", dims.height_m),
        ("width", dims.width_m),
        ("length", dims.length_m),
        ("weight", dims.weight_t),
    )
    return {key: value for key, value in pairs if value is not None}


def _parse(response: httpx.Response, *, with_extras: bool = True) -> RoutedLeg:
    """Untrusted provider data: anything malformed is an error."""
    try:
        feature: Any = response.json()["features"][0]
        summary = feature["properties"]["summary"]
        distance_m = round(float(summary["distance"]))
        duration_s = round(float(summary["duration"]))
        coords = feature["geometry"]["coordinates"]
        line = [(float(c[0]), float(c[1])) for c in coords]
        if len(line) < 2 or distance_m < 0 or duration_s < 0:
            raise ValueError
        countries = _countries(feature) if with_extras else ()
        unpaved_m = _unpaved_m(feature) if with_extras else None
        has_ferry = _has_ferry(feature) if with_extras else None
    except ValueError, KeyError, IndexError, TypeError:
        raise RoutingError("Routing provider returned an invalid response") from None
    return RoutedLeg(
        distance_m,
        duration_s,
        simplify_line(line, SIMPLIFY_TOLERANCE_M),
        countries,
        unpaved_m,
        has_ferry,
    )


def _extra(feature: Any, name: str) -> Any:
    """One `extras` entry, None when absent. A non-object `extras` raises ValueError."""
    extras = feature["properties"].get("extras")
    if extras is None:
        return None
    if not isinstance(extras, dict):
        raise ValueError
    return extras.get(name)


def _int(value: object) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise ValueError
    return value


def _summary(info: Any) -> list[tuple[int, float]]:
    """`(value, distance)` pairs of an extra's `summary`; malformed entries raise ValueError."""
    if not isinstance(info, dict):
        raise ValueError
    summary = info.get("summary")
    if summary is None:
        return []
    if not isinstance(summary, list):
        raise ValueError
    out: list[tuple[int, float]] = []
    for item in summary:
        if not isinstance(item, dict):
            raise ValueError
        distance = item["distance"]
        if (
            isinstance(distance, bool)
            or not isinstance(distance, int | float)
            or not math.isfinite(distance)
            or distance < 0
        ):
            raise ValueError
        out.append((_int(item["value"]), float(distance)))
    return out


def _triples(info: Any) -> list[int]:
    """Third element of each `values` triple; malformed triples raise ValueError."""
    if not isinstance(info, dict):
        raise ValueError
    values = info.get("values")
    if values is None:
        return []
    if not isinstance(values, list):
        raise ValueError
    out: list[int] = []
    for triple in values:
        if not (isinstance(triple, list) and len(triple) == 3):
            raise ValueError
        out.append(_int(triple[2]))
    return out


def _unpaved_m(feature: Any) -> int | None:
    """Metres on unpaved surfaces from `extras.surface.summary`; None without surface data."""
    info = _extra(feature, "surface")
    if info is None:
        return None
    summary = _summary(info)
    if "summary" not in info:
        raise ValueError
    return round(sum(d for value, d in summary if value in ORS_UNPAVED_SURFACES))


def _has_ferry(feature: Any) -> bool | None:
    """Ferry on the route from waytype (id 9) or waycategory (bit 4); None when neither is known."""
    waytype = _extra(feature, "waytype")
    waycategory = _extra(feature, "waycategory")
    if waytype is None and waycategory is None:
        return None
    ferry = False
    if waytype is not None:
        ids = [v for v, _ in _summary(waytype)] + _triples(waytype)
        ferry = ORS_WAYTYPE_FERRY in ids
    if waycategory is not None:
        ferry = any(c & ORS_WAYCATEGORY_FERRY for c in _triples(waycategory)) or ferry
    return ferry


def _countries(feature: Any) -> tuple[str, ...]:
    """ISO codes from `extras.countryinfo.values` ([from, to, country_id] triples).

    Missing countryinfo means no country data (empty). Malformed triples raise ValueError.
    Ids outside ORS_COUNTRY_IDS are dropped.
    """
    extras = feature["properties"].get("extras")
    if extras is None:
        return ()
    if not isinstance(extras, dict):
        raise ValueError
    info = extras.get("countryinfo")
    if info is None:
        return ()
    values = info["values"]
    if not isinstance(values, list):
        raise ValueError
    codes: set[str] = set()
    for triple in values:
        if not (isinstance(triple, list) and len(triple) == 3 and isinstance(triple[2], int)):
            raise ValueError
        code = ORS_COUNTRY_IDS.get(triple[2])
        if code is not None:
            codes.add(code)
    return tuple(sorted(codes))


def get_router(settings: Annotated[Settings, Depends(get_settings)]) -> OrsRouter:
    """FastAPI dependency (override in tests). Without a key, `route` raises."""
    key = settings.ors_key
    return OrsRouter(
        key.get_secret_value() if key else None,
        base_url=settings.ors_url,
        daily_cap=shared_cap("ors-route", settings.routing_daily_limit),
        matrix_daily_cap=shared_cap("ors-matrix", settings.routing_matrix_daily_limit),
    )
