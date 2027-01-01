"""Place names per language, and the category label an unnamed place shows instead.

`places.name` is the default name (the first one stored, empty for an unnamed POI);
`places.names` maps a two-letter language to the name the geocoder gave in that language.
"""

from collections.abc import Mapping
from typing import Any, Protocol

from sqlalchemy import ColumnElement, case, func

DEFAULT_LABEL_LANG = "en"

# Label of an unnamed place by category and language. Mirrors `pois:category.*` in the
# frontend catalogs; the server uses it where it writes a name into a prompt or a feed.
CATEGORY_LABELS: Mapping[str, Mapping[str, str]] = {
    "campsite": {"en": "Campsite", "de": "Campingplatz", "es": "Camping", "fr": "Camping"},
    "overnight_parking": {
        "en": "Overnight parking",
        "de": "Stellplatz",
        "es": "Aparcamiento nocturno",
        "fr": "Parking de nuit",
    },
    "dump_station": {
        "en": "Dump station",
        "de": "Entsorgungsstation",
        "es": "Punto de vaciado",
        "fr": "Station de vidange",
    },
    "fuel": {"en": "Fuel station", "de": "Tankstelle", "es": "Gasolinera", "fr": "Station-service"},
    "charging": {
        "en": "Charging station",
        "de": "Ladestation",
        "es": "Punto de recarga",
        "fr": "Borne de recharge",
    },
    "hostel": {"en": "Hostel", "de": "Hostel", "es": "Albergue", "fr": "Auberge de jeunesse"},
    "hotel": {"en": "Hotel", "de": "Hotel", "es": "Hotel", "fr": "Hôtel"},
    "guest_house": {
        "en": "Guest house",
        "de": "Pension",
        "es": "Casa de huéspedes",
        "fr": "Maison d’hôtes",
    },
    "sight": {
        "en": "Sight",
        "de": "Sehenswürdigkeit",
        "es": "Lugar de interés",
        "fr": "Site touristique",
    },
    "museum": {"en": "Museum", "de": "Museum", "es": "Museo", "fr": "Musée"},
    "food": {"en": "Restaurant", "de": "Restaurant", "es": "Restaurante", "fr": "Restaurant"},
    "cafe": {"en": "Cafe", "de": "Café", "es": "Cafetería", "fr": "Café"},
    "bar": {"en": "Bar", "de": "Bar", "es": "Bar", "fr": "Bar"},
    "park": {"en": "Park", "de": "Park", "es": "Parque", "fr": "Parc"},
    "aquarium": {"en": "Aquarium", "de": "Aquarium", "es": "Acuario", "fr": "Aquarium"},
    "indoor_pool": {
        "en": "Indoor pool",
        "de": "Hallenbad",
        "es": "Piscina cubierta",
        "fr": "Piscine couverte",
    },
    "thermal_bath": {
        "en": "Thermal bath",
        "de": "Thermalbad",
        "es": "Balneario",
        "fr": "Bains thermaux",
    },
    "cinema": {"en": "Cinema", "de": "Kino", "es": "Cine", "fr": "Cinéma"},
    "climbing_hall": {
        "en": "Climbing hall",
        "de": "Kletterhalle",
        "es": "Rocódromo",
        "fr": "Salle d’escalade",
    },
    "mall": {
        "en": "Shopping centre",
        "de": "Einkaufszentrum",
        "es": "Centro comercial",
        "fr": "Centre commercial",
    },
    "covered_market": {
        "en": "Covered market",
        "de": "Markthalle",
        "es": "Mercado cubierto",
        "fr": "Marché couvert",
    },
    "library": {"en": "Library", "de": "Bibliothek", "es": "Biblioteca", "fr": "Bibliothèque"},
}


def language_of(locale: str | None) -> str | None:
    """Two-letter language of a locale such as `de` or `pt-BR`; None for empty."""
    return locale[:2].lower() if locale else None


def category_label(category: str | None, lang: str | None = None) -> str:
    """The label of an unnamed place's category in `lang`, English when the language is unknown;
    empty when the category has none."""
    labels = CATEGORY_LABELS.get(category or "")
    if not labels:
        return ""
    return labels.get(language_of(lang) or "", labels[DEFAULT_LABEL_LANG])


class _Named(Protocol):
    name: str


def place_name(place: _Named, lang: str | None = None) -> str:
    """The name in `lang`, else the stored default, else (an unnamed place) its category label."""
    key = language_of(lang)
    if key:
        named: str | None = (getattr(place, "names", None) or {}).get(key)
        if named:
            return named
    if place.name and not getattr(place, "unnamed", False):
        return place.name
    return category_label(getattr(place, "category", None), lang) or place.name


def place_name_expr(place: Any, lang: str | None = None) -> ColumnElement[str]:
    """SQL twin of `place_name` for queries that select names (feeds, exports): the name in `lang`,
    else the default name, else the category label. `place` is `Place` or an alias of it."""
    parts: list[ColumnElement[str]] = []
    key = language_of(lang)
    if key:
        parts.append(func.nullif(place.names[key].as_string(), ""))
    parts.append(func.nullif(place.name, ""))
    labels = {c: category_label(c, lang) for c in CATEGORY_LABELS}
    parts.append(case(labels, value=place.category, else_=""))
    return func.coalesce(*parts)
