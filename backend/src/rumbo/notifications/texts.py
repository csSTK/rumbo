"""Server-side push texts: title and body per kind in the recipient's language.

Rendered from the kind and the short params in `Notification.payload` (never secrets); a
missing param falls back to a neutral phrase. Unknown locales fall back to English. The deep
link is `payload["url"]`, accepted only as a same-origin path.
"""

from collections import defaultdict
from typing import Any

# kind -> locale -> (title, body). Params: trip, label, minutes, date, title, kind.
_TEXTS: dict[str, dict[str, tuple[str, str]]] = {
    "transport_delay": {
        "en": ("Delay on your trip", "{label} is about {minutes} min late ({trip})."),
        "de": (
            "Verspätung auf deiner Reise",
            "{label} hat ca. {minutes} Min. Verspätung ({trip}).",
        ),
    },
    "transport_cancelled": {
        "en": ("Cancellation", "{label} was cancelled ({trip})."),
        "de": ("Ausfall", "{label} fällt aus ({trip})."),
    },
    "platform_change": {
        "en": ("Platform change", "{label} has a new platform ({trip})."),
        "de": ("Gleiswechsel", "{label} fährt von einem anderen Gleis ({trip})."),
    },
    "connection_at_risk": {
        "en": ("Connection at risk", "Your connection to {label} may be missed ({trip})."),
        "de": ("Anschluss gefährdet", "Dein Anschluss nach {label} wird knapp ({trip})."),
    },
    "booking_imported": {
        "en": ("Booking ready to review", "A booking was imported into {trip}. Check it."),
        "de": ("Buchung zur Prüfung", "Eine Buchung wurde in {trip} importiert. Bitte prüfen."),
    },
    "settle_up": {
        "en": ("Time to settle up", "There are open balances in {trip}."),
        "de": ("Zeit für den Ausgleich", "In {trip} gibt es offene Salden."),
    },
    "document_expiring": {
        "en": ("Document expires soon", "Your {kind} expires on {date}."),
        "de": ("Dokument läuft bald ab", "Dein Dokument ({kind}) läuft am {date} ab."),
    },
    "poll_closed": {
        "en": ("Poll closed", "The poll in {trip} is closed. See the result."),
        "de": (
            "Abstimmung beendet",
            "Die Abstimmung in {trip} ist beendet. Sieh dir das Ergebnis an.",
        ),
    },
    "trip_invite": {
        "en": ("Trip invitation", "You were invited to {trip}."),
        "de": ("Einladung zu einer Reise", "Du wurdest zu {trip} eingeladen."),
    },
}
_FALLBACK = {
    "en": ("Rumbo", "You have a new notification."),
    "de": ("Rumbo", "Du hast eine neue Benachrichtigung."),
}
_NEUTRAL = {"en": "your trip", "de": "deine Reise"}
_MAX_PARAM = 80


def safe_path(value: Any) -> str:
    """A same-origin path ('/x'), else '/'."""
    if (
        isinstance(value, str)
        and value.startswith("/")
        and not value.startswith("//")
        and "\\" not in value
    ):
        return value[:512]
    return "/"


def render_push(kind: str, payload: dict[str, Any], locale: str, tag: str) -> dict[str, str]:
    lang = locale if locale in _FALLBACK else "en"
    title, body = _TEXTS.get(kind, {}).get(lang) or _FALLBACK[lang]
    params: defaultdict[str, str] = defaultdict(lambda: _NEUTRAL[lang])
    for key, value in payload.items():
        if isinstance(value, str | int | float) and not isinstance(value, bool):
            params[key] = str(value)[:_MAX_PARAM]
    # "{trip}" with no trip name reads best as "your trip"; the others as a plain dash.
    try:
        body = body.format_map(params)
    except (KeyError, ValueError, IndexError):
        body = _FALLBACK[lang][1]
    return {
        "kind": kind,
        "title": title,
        "body": body,
        "url": safe_path(payload.get("url")),
        "tag": tag,
    }
