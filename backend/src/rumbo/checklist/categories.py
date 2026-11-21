"""Preset packing categories: stable keys (the UI translates them), plus the mapping from the
English and German labels older data and AI output used. Custom text is kept as typed."""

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
    "clothes": ("clothes", "clothing", "kleidung"),
    "toiletries": ("toiletries", "hygiene", "kulturbeutel", "toilettenartikel"),
    "health": ("health", "medication", "medicine", "first aid", "gesundheit", "medikamente"),
    "documents": ("documents", "dokumente", "papiere", "unterlagen"),
    "electronics": ("electronics", "elektronik", "technik"),
    "going_out": ("going out", "going_out", "ausgehen"),
    "outdoor": ("outdoor", "outdoors"),
    "camping": ("camping",),
    "kitchen": ("kitchen", "küche", "kueche"),
    "kids": ("kids", "children", "kinder"),
    "misc": ("misc", "miscellaneous", "other", "sonstiges", "diverses", "verschiedenes"),
}
_BY_LABEL: dict[str, str] = {
    label: key for key, labels in _LABELS.items() for label in (key, *labels)
}


def normalize_category(value: str | None) -> str | None:
    """Known preset keys and their en/de labels (case and surrounding space ignored) become the
    key; anything else is returned trimmed; None stays None."""
    if value is None:
        return None
    text = value.strip()
    return _BY_LABEL.get(" ".join(text.casefold().split()), text)
