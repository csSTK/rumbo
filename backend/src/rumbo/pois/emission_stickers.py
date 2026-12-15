"""Low-emission zone stickers and registrations per European country (static table, ISO 3166-1
alpha-2 keys).

A sticker is a physical or digital badge a vehicle must carry to enter a low-emission zone;
a registration is a one-off record of the vehicle with the zone operator. Names and how-to
texts are not stored here: the frontend has i18n keys per sticker key. Rules differ between
cities and regions inside a country, so each entry is a national starting point, not a
complete list of zones. Check the linked official page before travelling.

Sources (official government or agency pages only), as of 2026-12-07:
- DE umweltplakette (sticker): Umweltbundesamt overview of environmental zones,
  https://gis.uba.de/website/umweltzonen/ (the green sticker is the usual requirement).
- FR crit_air (sticker): Ministère de la Transition écologique, Crit'Air certificate,
  https://www.certificat-air.gouv.fr/ (required in ZFE-m zones and during pollution peaks).
- AT umweltpickerl (sticker): Bundesministerium für Land- und Forstwirtschaft, Klima- und
  Umweltschutz, https://www.bmluk.gv.at/ . The ministry page on the sticker itself could not
  be confirmed; the entry is kept at the ministry's domain. Passenger-car applicability is
  not verified: the sticker is mainly relevant to commercial vehicles.
- ES distintivo_ambiental (sticker): Dirección General de Tráfico electronic headquarters,
  https://sede.dgt.gob.es/ (the DGT badge: 0, ECO, C or B; local zones set their own rules).
- BE lez_registration (registration): Brussels-Capital Region low-emission zone portal,
  https://www.lez.brussels/lez/en/ (vehicles registered abroad register before driving in).
- DK miljoezone (registration): Danish environmental zone registration portal under the
  Miljøstyrelsen rules, https://www.miljoezoner.dk/ (registration is required for some
  foreign-registered vehicles).
"""

from dataclasses import dataclass
from datetime import date
from enum import StrEnum


class StickerRequirement(StrEnum):
    STICKER = "sticker"
    REGISTRATION = "registration"


@dataclass(frozen=True)
class StickerInfo:
    sticker: str  # stable key, ^[a-z_]+$; the client maps it to a localized name
    requirement: StickerRequirement
    info_url: str  # official https page
    as_of: date  # when the entry was last checked against the linked page


_AS_OF = date(2026, 12, 7)

COUNTRY_STICKERS: dict[str, StickerInfo] = {
    "AT": StickerInfo(
        "umweltpickerl", StickerRequirement.STICKER, "https://www.bmluk.gv.at/", _AS_OF
    ),
    "BE": StickerInfo(
        "lez_registration",
        StickerRequirement.REGISTRATION,
        "https://www.lez.brussels/lez/en/",
        _AS_OF,
    ),
    "DE": StickerInfo(
        "umweltplakette",
        StickerRequirement.STICKER,
        "https://gis.uba.de/website/umweltzonen/",
        _AS_OF,
    ),
    "DK": StickerInfo(
        "miljoezone", StickerRequirement.REGISTRATION, "https://www.miljoezoner.dk/", _AS_OF
    ),
    "ES": StickerInfo(
        "distintivo_ambiental", StickerRequirement.STICKER, "https://sede.dgt.gob.es/", _AS_OF
    ),
    "FR": StickerInfo(
        "crit_air", StickerRequirement.STICKER, "https://www.certificat-air.gouv.fr/", _AS_OF
    ),
}
