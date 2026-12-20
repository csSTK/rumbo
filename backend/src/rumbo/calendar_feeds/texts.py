"""Calendar feed wording per language, mirroring the frontend's `calendar`, `export` and
`bookings` catalogs (the .ics download). Unknown languages fall back to English."""

from rumbo.common.locales import DEFAULT_LOCALE, resolve_locale

TEXTS: dict[str, dict[str, str]] = {
    "en": {
        "day": "Day {n}: {title}",
        "day_only": "Day {n}",
        "calendar_name": "{title}",
        "start": "Start: {place}",
        "back": "Back: {place}",
        "lodging": "Stay: {place}",
        "lodging_fallback": "Lodging",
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
        "lodging_fallback": "Unterkunft",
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
    "es": {
        "day": "Día {n}: {title}",
        "day_only": "Día {n}",
        "calendar_name": "{title}",
        "start": "Salida: {place}",
        "back": "Regreso: {place}",
        "lodging": "Estancia: {place}",
        "lodging_fallback": "Alojamiento",
        "booking": "{type}: {provider}",
        "type.accommodation": "Alojamiento",
        "type.campsite": "Camping",
        "type.flight": "Vuelo",
        "type.train": "Tren",
        "type.bus": "Autobús",
        "type.ferry": "Ferri",
        "type.car_rental": "Alquiler de coche",
        "type.activity": "Actividad",
        "type.other": "Otro",
    },
    "fr": {
        "day": "Jour {n} : {title}",
        "day_only": "Jour {n}",
        "calendar_name": "{title}",
        "start": "Départ : {place}",
        "back": "Retour : {place}",
        "lodging": "Séjour : {place}",
        "lodging_fallback": "Hébergement",
        "booking": "{type} : {provider}",
        "type.accommodation": "Hébergement",
        "type.campsite": "Camping",
        "type.flight": "Vol",
        "type.train": "Train",
        "type.bus": "Bus",
        "type.ferry": "Ferry",
        "type.car_rental": "Location de voiture",
        "type.activity": "Activité",
        "type.other": "Autre",
    },
}


def text(locale: str | None, key: str, **params: str | int) -> str:
    """The wording for `key` in the user's language, with `{name}` placeholders filled."""
    template = TEXTS[resolve_locale(locale)][key]
    return template.format(**params)


def booking_type_label(locale: str | None, booking_type: str) -> str:
    """The label of a booking type; an unknown type is shown as it is."""
    key = f"type.{booking_type}"
    return text(locale, key) if key in TEXTS[DEFAULT_LOCALE] else booking_type
