"""Toll and vignette information per European country (static table, ISO 3166-1 alpha-2 keys).

A leg's countries (from the routing provider) are filtered to those that need a vignette or a
distance-based toll; the result is stored as `RouteLeg.toll_countries`. Countries not in the
table are treated as having no toll.

Toll types are a point-in-time summary for planning, not legal advice: check the linked official
page before travelling. Entries marked NONE for passenger cars (e.g. Germany: truck-only tolls)
have no link. Known simplifications: Norway's AutoPASS charges per toll point and is listed as
DISTANCE; bridge and tunnel tolls (e.g. UK Dartford, Ireland M50 barriers, Andorra's Envalira
tunnel) are not listed.

Sources for the entries checked for the 2026 correction (web search; official sites only where
noted):
- MK North Macedonia: DISTANCE. Motorway tolls are paid per section at toll booths, no vignette.
  Rates are published by the Public Enterprise for State Roads, https://roads.org.mk (toll rates
  page read; the "no vignette" statement was not on that page, it comes from secondary guides).
- BA Bosnia and Herzegovina: DISTANCE. Tolls on the Federation A1/Corridor Vc are charged at exit
  toll plazas by JP Autoceste FBiH, https://www.autoceste.ba (the site could not be fetched:
  certificate error, operator name from press reports). Republika Srpska (Autoputevi RS) is not
  linked here.
- MD Moldova: VIGNETTE. Foreign-registered vehicles need an electronic vignette (e-vinieta) on the
  national road network, portal https://evinieta.gov.md (National Roads Administration; the
  portal page read did not state who must buy it, the foreign-only rule is from tolls.eu).
- BY Belarus: DISTANCE. BelToll per-km charge with an on-board unit, for vehicles registered
  outside the EAEU (Wikipedia, citing the decree and law summaries). Operator https://beltoll.by
  (homepage read, no rates on it). The car rate is NOT verified: the embassy page gives EUR
  0.040/km for vehicles up to 3.5 t (older rate); a 2026 rate change was reported for vehicles
  above 3.5 t only.
- AD Andorra and XK Kosovo: NONE. No motorway tolls or vignette found in travel sources; no
  official government confirmation found. Andorra's Envalira tunnel fee is not listed (tunnel).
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
    "AL", "BE", "CY", "DK", "EE", "FI", "DE", "IS", "IE", "LV", "LI", "LT", "LU",
    "MT", "MC", "ME", "NL", "SE", "GB", "UA", "VA", "AD", "XK",
)  # fmt: skip

COUNTRY_TOLLS: dict[str, TollInfo] = {
    **{code: TollInfo(TollType.NONE, None) for code in _NO_TOLLS},
    "AT": TollInfo(TollType.VIGNETTE, "https://www.asfinag.at"),
    "BG": TollInfo(TollType.VIGNETTE, "https://www.bgtoll.bg"),
    "CH": TollInfo(TollType.VIGNETTE, "https://www.ezv.admin.ch"),
    "CZ": TollInfo(TollType.VIGNETTE, "https://www.edalnice.cz"),
    "HU": TollInfo(TollType.VIGNETTE, "https://www.nemzetiutdij.hu"),
    "MD": TollInfo(TollType.VIGNETTE, "https://evinieta.gov.md"),
    "RO": TollInfo(TollType.VIGNETTE, "https://www.roviniete.ro"),
    "SI": TollInfo(TollType.VIGNETTE, "https://www.dars.si"),
    "SK": TollInfo(TollType.VIGNETTE, "https://www.eznamka.sk"),
    "BA": TollInfo(TollType.DISTANCE, "https://www.autoceste.ba"),
    "BY": TollInfo(TollType.DISTANCE, "https://beltoll.by"),
    "ES": TollInfo(TollType.DISTANCE, "https://www.dgt.es"),
    "FR": TollInfo(TollType.DISTANCE, "https://www.autoroutes.fr"),
    "GR": TollInfo(TollType.DISTANCE, "https://www.gov.gr"),
    "HR": TollInfo(TollType.DISTANCE, "https://www.hac.hr"),
    "IT": TollInfo(TollType.DISTANCE, "https://www.autostrade.it"),
    "MK": TollInfo(TollType.DISTANCE, "https://roads.org.mk"),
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
