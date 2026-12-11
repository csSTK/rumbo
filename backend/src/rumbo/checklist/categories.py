"""Preset packing categories: stable keys (the UI translates them), plus the mapping from the
English, German, Spanish and French labels older data, other UI languages and AI output used.
Custom text is kept as typed."""

import unicodedata
from typing import Literal, get_args

PresetCategory = Literal[
    "clothes",
    "toiletries",
    "health",
    "documents",
    "electronics",
    "going_out",
    "outdoor",
    "camping",
    "kitchen",
    "kids",
    "misc",
]
PRESET_CATEGORIES: tuple[str, ...] = get_args(PresetCategory)

_LABELS: dict[str, tuple[str, ...]] = {
    "clothes": (
        "clothes",
        "clothing",
        "kleidung",
        "ropa",
        "vestimenta",
        "prendas",
        "vêtements",
        "vetements",
    ),
    "toiletries": (
        "toiletries",
        "hygiene",
        "kulturbeutel",
        "toilettenartikel",
        "neceser",
        "aseo",
        "artículos de aseo",
        "productos de aseo",
        "higiene",
        "trousse de toilette",
        "trousse de toilettes",
        "hygiène",
    ),
    "health": (
        "health",
        "medication",
        "medicine",
        "first aid",
        "gesundheit",
        "medikamente",
        "salud",
        "medicamentos",
        "botiquín",
        "primeros auxilios",
        "santé",
        "médicaments",
        "pharmacie",
        "premiers secours",
    ),
    "documents": (
        "documents",
        "dokumente",
        "papiere",
        "unterlagen",
        "documentos",
        "papeles",
        "papiers",
    ),
    "electronics": (
        "electronics",
        "elektronik",
        "technik",
        "electrónica",
        "electrónicos",
        "tecnología",
        "électronique",
    ),
    "going_out": (
        "going out",
        "going_out",
        "ausgehen",
        "salir",
        "salidas",
        "vida nocturna",
        "sortie",
        "sorties",
    ),
    "outdoor": (
        "outdoor",
        "outdoors",
        "aire libre",
        "al aire libre",
        "exterior",
        "plein air",
        "extérieur",
    ),
    "camping": ("camping",),
    "kitchen": ("kitchen", "küche", "kueche", "cocina", "cuisine"),
    "kids": ("kids", "children", "kinder", "niños", "ninos", "infantil", "enfants"),
    "misc": (
        "misc",
        "miscellaneous",
        "other",
        "sonstiges",
        "diverses",
        "verschiedenes",
        "varios",
        "otros",
        "diversos",
        "miscelánea",
        "divers",
        "autres",
    ),
}


def _fold(text: str) -> str:
    """Case-, accent- and whitespace-insensitive form of a label ('Vêtements' -> 'vetements')."""
    decomposed = unicodedata.normalize("NFKD", text.casefold())
    bare = "".join(c for c in decomposed if not unicodedata.combining(c))
    return " ".join(bare.split())


_BY_LABEL: dict[str, str] = {
    _fold(label): key for key, labels in _LABELS.items() for label in (key, *labels)
}


def normalize_category(value: str | None) -> str | None:
    """Known preset keys and their en/de/es/fr labels (case, accents and surrounding space
    ignored) become the key; anything else is returned trimmed; None stays None."""
    if value is None:
        return None
    text = value.strip()
    return _BY_LABEL.get(_fold(text), text)
