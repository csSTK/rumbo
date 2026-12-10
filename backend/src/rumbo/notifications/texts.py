"""Server-side push texts: title and body per kind in the recipient's language.

Rendered from the kind and the short params in `Notification.payload` (never secrets); a
missing param falls back to a neutral phrase. Unknown locales fall back to English. The deep
link is `payload["url"]`, accepted only as a same-origin path.
"""

from collections import defaultdict
from datetime import date
from typing import Any

# kind -> locale -> (title, body). Params: trip, label, minutes, date, title, kind, mode, time,
# place.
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
    "poll_started": {
        "en": ("New poll", "A poll started in {trip}. Cast your vote."),
        "de": ("Neue Abstimmung", "In {trip} läuft eine neue Abstimmung. Gib deine Stimme ab."),
    },
    "trip_invite": {
        "en": ("Trip invitation", "You were invited to {trip}."),
        "de": ("Einladung zu einer Reise", "Du wurdest zu {trip} eingeladen."),
    },
    "member_joined": {
        "en": ("New member", "{name} joined {trip} via link."),
        "de": ("Neues Mitglied", "{name} ist {trip} per Link beigetreten."),
    },
    "check_in": {
        "en": (
            "Time to check in",
            "Online check-in for your {mode} at {time} is usually open now ({trip}).",
        ),
        "de": (
            "Zeit zum Einchecken",
            "Online-Check-in ist meist jetzt offen: {mode} um {time} ({trip}).",
        ),
    },
    "time_to_leave": {
        "en": ("Time to leave", "Leave in time for your {mode} at {time} ({trip})."),
        "de": ("Zeit zum Aufbruch", "Brich rechtzeitig auf: {mode} um {time} ({trip})."),
    },
    "lodging_check_out": {
        "en": ("Check-out today", "You check out of {place} today ({trip})."),
        "de": ("Heute Check-out", "Heute checkst du aus: {place} ({trip})."),
    },
}
# Reminder kinds whose `mode` param is a travel mode, rendered as a word. German words are
# article-free so they fit both sentences ("Flug um 10:30"); other values read as the neutral word.
_MODE_KINDS = frozenset({"check_in", "time_to_leave"})
_MODE_WORDS: dict[str, dict[str, str]] = {
    "en": {"flight": "flight", "train": "train", "bus": "bus", "ferry": "ferry"},
    "de": {"flight": "Flug", "train": "Zug", "bus": "Bus", "ferry": "Fähre"},
}
_MODE_NEUTRAL = {"en": "departure", "de": "Abfahrt"}
_FALLBACK = {
    "en": ("Rumbo", "You have a new notification."),
    "de": ("Rumbo", "Du hast eine neue Benachrichtigung."),
}
# Document kinds as they read inside a sentence (mirrors the document vault's kind labels);
# anything else reads as a generic "document".
_DOCUMENT_KINDS: dict[str, dict[str, str]] = {
    "en": {
        "passport": "passport",
        "visa": "visa",
        "insurance": "insurance",
        "id_card": "ID card",
        "other": "document",
    },
    "de": {
        "passport": "Reisepass",
        "visa": "Visum",
        "insurance": "Versicherung",
        "id_card": "Personalausweis",
        "other": "Dokument",
    },
}
_GENERIC_DOCUMENT = {"en": "document", "de": "Dokument"}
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


def _format_date(value: str, lang: str) -> str:
    """An ISO date as 01.12.2026 (de) or 12/01/2026 (en); anything else stays as given."""
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return value
    return parsed.strftime("%d.%m.%Y" if lang == "de" else "%m/%d/%Y")


def render_push(kind: str, payload: dict[str, Any], locale: str, tag: str) -> dict[str, str]:
    lang = locale if locale in _FALLBACK else "en"
    title, body = _TEXTS.get(kind, {}).get(lang) or _FALLBACK[lang]
    params: defaultdict[str, str] = defaultdict(lambda: _NEUTRAL[lang])
    for key, value in payload.items():
        if isinstance(value, str | int | float) and not isinstance(value, bool):
            params[key] = str(value)[:_MAX_PARAM]
    if kind in _MODE_KINDS:
        mode = payload.get("mode")
        params["mode"] = (
            _MODE_WORDS[lang].get(mode, _MODE_NEUTRAL[lang])
            if isinstance(mode, str)
            else _MODE_NEUTRAL[lang]
        )
    if kind == "document_expiring":
        if "kind" in params:
            params["kind"] = _DOCUMENT_KINDS[lang].get(params["kind"], _GENERIC_DOCUMENT[lang])
        if "date" in params:
            params["date"] = _format_date(params["date"], lang)
    # "{trip}" with no trip name reads best as "your trip"; the others as a plain dash.
    try:
        body = body.format_map(params)
    except KeyError, ValueError, IndexError:
        body = _FALLBACK[lang][1]
    return {
        "kind": kind,
        "title": title,
        "body": body,
        "url": safe_path(payload.get("url")),
        "tag": tag,
    }
