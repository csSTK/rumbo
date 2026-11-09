"""Toll and vignette information per European country (static table, ISO 3166-1 alpha-2 keys).

A leg's countries (from the routing provider) are filtered to those that need a vignette or a
distance-based toll; the result is stored as `RouteLeg.toll_countries`. Countries not in the
table are treated as having no toll.

Toll types are a point-in-time summary for planning, not legal advice: check the linked official
page before travelling. Entries marked NONE for passenger cars (e.g. Germany: truck-only tolls)
have no link. Known simplifications: Norway's AutoPASS charges per toll point and is listed as
DISTANCE; bridge and tunnel tolls (e.g. UK Dartford, Ireland M50 barriers) are not listed.
"""

from collections.abc import Iterable
from dataclasses import dataclass
from enum import StrEnum


class TollType(StrEnum):
    VIGNETTE = "vignette"
    DISTANCE = "distance"
    NONE = "none"


@dataclass(frozen=True)
class TollInfo:
    toll_type: TollType
    info_url: str | None  # official page; required when toll_type is not NONE


_NO_TOLLS = (
    "AL", "BY", "BE", "BA", "CY", "DK", "EE", "FI", "DE", "IS", "IE", "LV", "LI", "LT", "LU",
    "MK", "MT", "MD", "MC", "ME", "NL", "SE", "GB", "UA", "VA",
)  # fmt: skip

COUNTRY_TOLLS: dict[str, TollInfo] = {
    **{code: TollInfo(TollType.NONE, None) for code in _NO_TOLLS},
    "AT": TollInfo(TollType.VIGNETTE, "https://www.asfinag.at"),
    "BG": TollInfo(TollType.VIGNETTE, "https://www.bgtoll.bg"),
    "CH": TollInfo(TollType.VIGNETTE, "https://www.ezv.admin.ch"),
    "CZ": TollInfo(TollType.VIGNETTE, "https://www.edalnice.cz"),
    "HU": TollInfo(TollType.VIGNETTE, "https://www.nemzetiutdij.hu"),
    "RO": TollInfo(TollType.VIGNETTE, "https://www.roviniete.ro"),
    "SI": TollInfo(TollType.VIGNETTE, "https://www.dars.si"),
    "SK": TollInfo(TollType.VIGNETTE, "https://www.eznamka.sk"),
    "ES": TollInfo(TollType.DISTANCE, "https://www.dgt.es"),
    "FR": TollInfo(TollType.DISTANCE, "https://www.autoroutes.fr"),
    "GR": TollInfo(TollType.DISTANCE, "https://www.gov.gr"),
    "HR": TollInfo(TollType.DISTANCE, "https://www.hac.hr"),
    "IT": TollInfo(TollType.DISTANCE, "https://www.autostrade.it"),
    "NO": TollInfo(TollType.DISTANCE, "https://www.autopass.no"),
    "PL": TollInfo(TollType.DISTANCE, "https://www.etoll.gov.pl"),
    "PT": TollInfo(TollType.DISTANCE, "https://www.infraestruturasdeportugal.pt"),
    "RS": TollInfo(TollType.DISTANCE, "https://www.putevi-srbije.rs"),
    "TR": TollInfo(TollType.DISTANCE, "https://www.kgm.gov.tr"),
}


def countries_needing_tolls(codes: Iterable[str]) -> list[str]:
    """Sorted, unique subset of `codes` that needs a vignette or distance toll."""
    return sorted(
        {
            code
            for code in codes
            if (info := COUNTRY_TOLLS.get(code)) is not None and info.toll_type is not TollType.NONE
        }
    )
