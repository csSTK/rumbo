"""Server-side push texts: title and body per kind in the recipient's language.

Rendered from the kind and the short params in `Notification.payload` (never secrets); a
missing param falls back to a neutral phrase. Regional tags ('fr-CA') map to their language;
unknown locales fall back to English. The deep link is `payload["url"]`, accepted only as a
same-origin path.
"""

from collections import defaultdict
from datetime import date
from typing import Any

from rumbo.common.locales import resolve_locale

# kind -> locale -> (title, body). Params: trip, label, minutes, date, title, kind, mode, time,
# place.
_TEXTS: dict[str, dict[str, tuple[str, str]]] = {
    "transport_delay": {
        "en": ("Delay on your trip", "{label} is about {minutes} min late ({trip})."),
        "de": (
            "Verspätung auf deiner Reise",
            "{label} hat ca. {minutes} Min. Verspätung ({trip}).",
        ),
        "es": ("Retraso en tu viaje", "{label} lleva unos {minutes} min de retraso ({trip})."),
        "fr": ("Retard sur ton voyage", "{label} a environ {minutes} min de retard ({trip})."),
    },
    "transport_cancelled": {
        "en": ("Cancellation", "{label} was cancelled ({trip})."),
        "de": ("Ausfall", "{label} fällt aus ({trip})."),
        "es": ("Cancelación", "{label} se ha cancelado ({trip})."),
        "fr": ("Annulation", "{label} a été annulé ({trip})."),
    },
    "platform_change": {
        "en": ("Platform change", "{label} has a new platform ({trip})."),
        "de": ("Gleiswechsel", "{label} fährt von einem anderen Gleis ({trip})."),
        "es": ("Cambio de andén", "{label} tiene un nuevo andén ({trip})."),
        "fr": ("Changement de quai", "{label} a un nouveau quai ({trip})."),
    },
    "connection_at_risk": {
        "en": ("Connection at risk", "Your connection to {label} may be missed ({trip})."),
        "de": ("Anschluss gefährdet", "Dein Anschluss nach {label} wird knapp ({trip})."),
        "es": ("Conexión en riesgo", "Puede que pierdas tu conexión con {label} ({trip})."),
        "fr": (
            "Correspondance en danger",
            "Tu risques de manquer ta correspondance pour {label} ({trip}).",
        ),
    },
    "booking_imported": {
        "en": ("Booking ready to review", "A booking was imported into {trip}. Check it."),
        "de": ("Buchung zur Prüfung", "Eine Buchung wurde in {trip} importiert. Bitte prüfen."),
        "es": ("Reserva lista para revisar", "Se ha importado una reserva en {trip}. Revísala."),
        "fr": ("Réservation à vérifier", "Une réservation a été importée dans {trip}. Vérifie-la."),
    },
    "settle_up": {
        "en": ("Time to settle up", "There are open balances in {trip}."),
        "de": ("Zeit für den Ausgleich", "In {trip} gibt es offene Salden."),
        "es": ("Hora de saldar cuentas", "Hay saldos pendientes en {trip}."),
        "fr": ("Moment de faire les comptes", "Il reste des soldes ouverts dans {trip}."),
    },
    "document_expiring": {
        "en": ("Document expires soon", "Your {kind} expires on {date}."),
        "de": ("Dokument läuft bald ab", "Dein Dokument ({kind}) läuft am {date} ab."),
        "es": ("Un documento caduca pronto", "Tu {kind} caduca el {date}."),
        "fr": ("Document bientôt expiré", "Ton document ({kind}) expire le {date}."),
    },
    "poll_closed": {
        "en": ("Poll closed", "The poll in {trip} is closed. See the result."),
        "de": (
            "Abstimmung beendet",
            "Die Abstimmung in {trip} ist beendet. Sieh dir das Ergebnis an.",
        ),
        "es": ("Votación cerrada", "La votación de {trip} ha terminado. Mira el resultado."),
        "fr": ("Sondage terminé", "Le sondage de {trip} est terminé. Consulte le résultat."),
    },
    "poll_started": {
        "en": ("New poll", "A poll started in {trip}. Cast your vote."),
        "de": ("Neue Abstimmung", "In {trip} läuft eine neue Abstimmung. Gib deine Stimme ab."),
        "es": ("Nueva votación", "Ha empezado una votación en {trip}. Emite tu voto."),
        "fr": ("Nouveau sondage", "Un sondage a démarré dans {trip}. Vote maintenant."),
    },
    "trip_invite": {
        "en": ("Trip invitation", "You were invited to {trip}."),
        "de": ("Einladung zu einer Reise", "Du wurdest zu {trip} eingeladen."),
        "es": ("Invitación a un viaje", "Te han invitado a {trip}."),
        "fr": ("Invitation à un voyage", "Tu as été invité à {trip}."),
    },
    "member_joined": {
        "en": ("New member", "{name} joined {trip} via link."),
        "de": ("Neues Mitglied", "{name} ist {trip} per Link beigetreten."),
        "es": ("Nuevo miembro", "{name} se ha unido a {trip} con un enlace."),
        "fr": ("Nouveau membre", "{name} a rejoint {trip} via un lien."),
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
        "es": (
            "Hora de hacer el check-in",
            "El check-in online de tu {mode} de las {time} suele estar abierto ya ({trip}).",
        ),
        "fr": (
            "Moment de s’enregistrer",
            "L’enregistrement en ligne pour ton {mode} de {time} est généralement ouvert ({trip}).",
        ),
    },
    "time_to_leave": {
        "en": ("Time to leave", "Leave in time for your {mode} at {time} ({trip})."),
        "de": ("Zeit zum Aufbruch", "Brich rechtzeitig auf: {mode} um {time} ({trip})."),
        "es": ("Hora de salir", "Sal con tiempo para tu {mode} de las {time} ({trip})."),
        "fr": ("Moment de partir", "Pars à temps pour ton {mode} de {time} ({trip})."),
    },
    "lodging_check_out": {
        "en": ("Check-out today", "You check out of {place} today ({trip})."),
        "de": ("Heute Check-out", "Heute checkst du aus: {place} ({trip})."),
        "es": ("Check-out hoy", "Hoy dejas {place} ({trip})."),
        "fr": (
            "Départ de l’hébergement aujourd’hui",
            "Tu quittes {place} aujourd’hui ({trip}).",
        ),
    },
}
# Reminder kinds whose `mode` param is a travel mode, rendered as a word. German, Spanish and
# French words are article-free so they fit both sentences ("Flug um 10:30"); other values
# read as the neutral word.
_MODE_KINDS = frozenset({"check_in", "time_to_leave"})
_MODE_WORDS: dict[str, dict[str, str]] = {
    "en": {"flight": "flight", "train": "train", "bus": "bus", "ferry": "ferry"},
    "de": {"flight": "Flug", "train": "Zug", "bus": "Bus", "ferry": "Fähre"},
    "es": {"flight": "vuelo", "train": "tren", "bus": "autobús", "ferry": "ferri"},
    "fr": {"flight": "vol", "train": "train", "bus": "bus", "ferry": "ferry"},
}
_MODE_NEUTRAL = {"en": "departure", "de": "Abfahrt", "es": "salida", "fr": "départ"}
_FALLBACK = {
    "en": ("Rumbo", "You have a new notification."),
    "de": ("Rumbo", "Du hast eine neue Benachrichtigung."),
    "es": ("Rumbo", "Tienes una notificación nueva."),
    "fr": ("Rumbo", "Tu as une nouvelle notification."),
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
    "es": {
        "passport": "pasaporte",
        "visa": "visado",
        "insurance": "seguro",
        "id_card": "documento de identidad",
        "other": "documento",
    },
    "fr": {
        "passport": "passeport",
        "visa": "visa",
        "insurance": "assurance",
        "id_card": "carte d’identité",
        "other": "document",
    },
}
_GENERIC_DOCUMENT = {"en": "document", "de": "Dokument", "es": "documento", "fr": "document"}
_NEUTRAL = {"en": "your trip", "de": "deine Reise", "es": "tu viaje", "fr": "ton voyage"}
_MAX_PARAM = 80
_DATE_FORMATS = {"de": "%d.%m.%Y", "es": "%d/%m/%Y", "fr": "%d/%m/%Y"}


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
    """An ISO date as 01.12.2026 (de), 01/12/2026 (es, fr) or 12/01/2026 (en); else as given."""
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return value
    return parsed.strftime(_DATE_FORMATS.get(lang, "%m/%d/%Y"))


def render_push(kind: str, payload: dict[str, Any], locale: str, tag: str) -> dict[str, str]:
    lang = resolve_locale(locale)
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
