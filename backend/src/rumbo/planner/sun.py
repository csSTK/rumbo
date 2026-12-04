"""Sunrise and sunset for a place and a local calendar date.

Pure, no I/O. Implements the NOAA Solar Calculator equations (Julian day and
century, geometric mean longitude and anomaly, equation of the centre,
apparent longitude, declination, equation of time, hour angle) for the zenith
90.833 deg (refraction plus the solar radius).

The date is the LOCAL calendar date in the given zone: the solar event is
solved for the local noon of that date (UTC offset of that zone on that date),
so zones ahead of or behind UTC get the sunrise and sunset of their own day.
Results are timezone-aware datetimes in that zone, rounded to the nearest
minute (seconds >= 30 round up). When the sun never sets (polar day) or never
rises (polar night) on that local date, sunrise and sunset are None and
`polar` is 'day' or 'night'.
"""

import math
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo

_ZENITH = 90.833


@dataclass(frozen=True)
class SunTimes:
    sunrise: datetime | None
    sunset: datetime | None
    polar: Literal["day", "night"] | None


def _sun_position(jc: float) -> tuple[float, float]:
    """Return (declination in degrees, equation of time in minutes)."""
    l0 = (280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360
    m = 357.52911 + jc * (35999.05029 - 0.0001537 * jc)
    e = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc)
    mr = math.radians(m)
    c = (
        math.sin(mr) * (1.914602 - jc * (0.004817 + 0.000014 * jc))
        + math.sin(2 * mr) * (0.019993 - 0.000101 * jc)
        + math.sin(3 * mr) * 0.000289
    )
    true_long = l0 + c
    omega = 125.04 - 1934.136 * jc
    app_long = true_long - 0.00569 - 0.00478 * math.sin(math.radians(omega))
    seconds = 21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))
    obliq0 = 23 + (26 + seconds / 60) / 60
    obliq = obliq0 + 0.00256 * math.cos(math.radians(omega))
    decl = math.degrees(math.asin(math.sin(math.radians(obliq)) * math.sin(math.radians(app_long))))
    y = math.tan(math.radians(obliq / 2)) ** 2
    l0r = math.radians(l0)
    eqtime = 4 * math.degrees(
        y * math.sin(2 * l0r)
        - 2 * e * math.sin(mr)
        + 4 * e * y * math.sin(mr) * math.cos(2 * l0r)
        - 0.5 * y * y * math.sin(4 * l0r)
        - 1.25 * e * e * math.sin(2 * mr)
    )
    return decl, eqtime


def _julian_century(day: date, minutes_utc: float) -> float:
    jd = day.toordinal() + 1721424.5 + minutes_utc / 1440
    return (jd - 2451545.0) / 36525.0


def _event_minutes_utc(
    lat: float, lon: float, day: date, offset_min: float
) -> tuple[float, float] | str:
    """UTC minutes (relative to 00:00 UTC of `day`) of sunrise and sunset, or 'day'/'night'."""
    # Declination and equation of time at local noon, as the NOAA calculator does.
    noon_utc = 720 - offset_min
    decl, eqtime = _sun_position(_julian_century(day, noon_utc))
    latr = math.radians(lat)
    declr = math.radians(decl)
    cos_ha = math.cos(math.radians(_ZENITH)) / (math.cos(latr) * math.cos(declr)) - math.tan(
        latr
    ) * math.tan(declr)
    if cos_ha < -1:
        return "day"
    if cos_ha > 1:
        return "night"
    ha = math.degrees(math.acos(cos_ha))
    solar_noon = 720 - 4 * lon - eqtime
    # Same solar day as the local noon: shift by whole days (zones far from UTC).
    solar_noon += 1440 * round((noon_utc - solar_noon) / 1440)
    return solar_noon - 4 * ha, solar_noon + 4 * ha


def sun_times(lat: float, lon: float, day: date, zone: str) -> SunTimes:
    tz = ZoneInfo(zone)
    local_noon = datetime.combine(day, time(12), tzinfo=tz)
    offset = local_noon.utcoffset()
    offset_min = offset.total_seconds() / 60 if offset else 0.0
    result = _event_minutes_utc(lat, lon, day, offset_min)
    if isinstance(result, str):
        return SunTimes(None, None, result)  # type: ignore[arg-type]
    rise_min, set_min = result
    base = datetime.combine(day, time(0), tzinfo=ZoneInfo("UTC"))

    def to_local(minutes: float) -> datetime:
        rounded = math.floor(minutes + 0.5)
        return (base + timedelta(minutes=rounded)).astimezone(tz)

    return SunTimes(to_local(rise_min), to_local(set_min), None)
