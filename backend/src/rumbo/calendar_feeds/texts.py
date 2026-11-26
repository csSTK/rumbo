"""Calendar feed wording per language, mirroring the frontend's `calendar`, `export` and
`bookings` catalogs (the .ics download). Unknown languages fall back to English."""

DEFAULT_LOCALE = "en"

TEXTS: dict[str, dict[str, str]] = {
    "en": {
        "day": "Day {n}: {title}",
        "day_only": "Day {n}",
        "calendar_name": "{title}",
        "start": "Start: {place}",
        "back": "Back: {place}",
        "lodging": "Stay: {place}",
        "booking": "{type}: {provider}",
        "type.accommodation": "Accommodation",
        "type.campsite": "Campsite",
        "type.flight": "Flight",
        "type.train": "Train",
        "type.bus": "Bus",
        "type.ferry": "Ferry",
        "type.car_rental": "Car rental",
        "type.activity": "Activity",
        "type.other": "Other",
    },
    "de": {
        "day": "Tag {n}: {title}",
        "day_only": "Tag {n}",
        "calendar_name": "{title}",
        "start": "Start: {place}",
        "back": "Zurück: {place}",
        "lodging": "Unterkunft: {place}",
        "booking": "{type}: {provider}",
        "type.accommodation": "Unterkunft",
        "type.campsite": "Campingplatz",
        "type.flight": "Flug",
        "type.train": "Zug",
        "type.bus": "Bus",
        "type.ferry": "Fähre",
        "type.car_rental": "Mietwagen",
        "type.activity": "Aktivität",
        "type.other": "Sonstiges",
    },
}


def resolve_locale(locale: str | None) -> str:
    """The supported language for a user locale such as 'de' or 'de-AT'; English otherwise."""
    base = (locale or "").replace("_", "-").split("-")[0].lower()
    return base if base in TEXTS else DEFAULT_LOCALE


def text(locale: str | None, key: str, **params: str | int) -> str:
    """The wording for `key` in the user's language, with `{name}` placeholders filled."""
    template = TEXTS[resolve_locale(locale)][key]
    return template.format(**params)


def booking_type_label(locale: str | None, booking_type: str) -> str:
    """The label of a booking type; an unknown type is shown as it is."""
    key = f"type.{booking_type}"
    return text(locale, key) if key in TEXTS[DEFAULT_LOCALE] else booking_type
