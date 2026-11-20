"""Toll and vignette information per European country (static table, ISO 3166-1 alpha-2 keys).

A leg's countries (from the routing provider) are filtered to those that need a vignette or a
distance-based toll; the result is stored as `RouteLeg.toll_countries`. Countries not in the
table are treated as having no toll.

Toll types are a point-in-time summary for planning, not legal advice: check the linked official
page before travelling. Entries marked NONE for passenger cars (e.g. Germany: truck-only tolls)
have no link. Known simplifications: Norway's AutoPASS charges per toll point and is listed as
DISTANCE; bridge and tunnel tolls (e.g. UK Dartford, Ireland M50 barriers, Andorra's Envalira
tunnel) are not listed.

Sources re-verified 2026-11-11 (official pages only; fetched with a summarising web tool):
- MK North Macedonia: DISTANCE. The state roads enterprise decision on the toll (Одлука за
  патарина, 2025, https://roads.org.mk/wp-content/uploads/2025/09/Одлука-патарина.pdf) sets
  per-section tolls in denars collected at toll stations (open and electronic/tag); the roads.org.mk
  homepage has a "Патарина" section and no vignette page. No official page states "no vignette"
  explicitly; the absence of any vignette on the operator's site plus the section-based decision
  is the basis.
- BA Bosnia and Herzegovina: DISTANCE. Two operators: JP Autoceste FBiH (https://www.autoceste.ba;
  the site still cannot be fetched, self-signed certificate error, so nothing was verified there)
  and JP Autoputevi Republike Srpske (https://www.autoputevirs.com, read 2026-11-11: toll
  calculator, TAG electronic collection; no prices on the page). Both links are in the table
  (`info_url` and `extra_urls`).
- MD Moldova: VIGNETTE. Electronic vignette portal https://evinieta.gov.md (National Roads
  Administration; the page read did not state who must buy it, the foreign-only rule is from
  tolls.eu, a secondary source).
- BY Belarus: VIGNETTE for cars. https://beltoll.by/ru/pay (operator page, read 2026-11-11):
  vehicles up to 3.5 t not registered in an EAEU state pay a flat electronic vignette, EUR 21
  (15 days),
  EUR 33 (30 days) or EUR 114 (calendar year), per Resolution No. 42 of the Ministry of Transport
  and Communications dated 24 August 2026; per-km rates (EUR 0.121-0.182) apply only above 3.5 t.
  This replaces the earlier per-km entry from secondary sources.
- AD Andorra and XK Kosovo: NONE. No official government page confirming "no toll" was found:
  Andorra's government pages were not located and Kosovo sources conflict (2026 aggregator guides
  disagree on whether R6/R7 charge tolls; the Ministry of Infrastructure was not found by search).
  Kept as NONE pending an official page. Andorra's Envalira tunnel fee is not listed (tunnel).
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
    extra_urls: tuple[str, ...] = ()  # further official operators (e.g. both BA entities)
    foreign_only: bool = False  # applies only to vehicles registered outside the country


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
    "MD": TollInfo(TollType.VIGNETTE, "https://evinieta.gov.md", foreign_only=True),
    "RO": TollInfo(TollType.VIGNETTE, "https://www.roviniete.ro"),
    "SI": TollInfo(TollType.VIGNETTE, "https://www.dars.si"),
    "SK": TollInfo(TollType.VIGNETTE, "https://www.eznamka.sk"),
    "BY": TollInfo(TollType.VIGNETTE, "https://beltoll.by", foreign_only=True),
    "BA": TollInfo(
        TollType.DISTANCE, "https://www.autoceste.ba", ("https://www.autoputevirs.com",)
    ),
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
