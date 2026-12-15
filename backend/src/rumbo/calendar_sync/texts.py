"""Wording of calendar sync events per language. Reuses the feed's texts (day, booking types)
and adds the lodging check-in/check-out titles. Unknown languages fall back to English."""

from rumbo.calendar_feeds.texts import booking_type_label
from rumbo.calendar_feeds.texts import text as feed_text
from rumbo.common.locales import resolve_locale

TEXTS: dict[str, dict[str, str]] = {
    "en": {"check_in": "Check-in: {place}", "check_out": "Check-out: {place}"},
    "de": {"check_in": "Check-in: {place}", "check_out": "Check-out: {place}"},
    "es": {"check_in": "Entrada: {place}", "check_out": "Salida: {place}"},
    "fr": {"check_in": "Arrivée : {place}", "check_out": "Départ : {place}"},
}


def text(locale: str | None, key: str, **params: str | int) -> str:
    """The wording for `key` in the member's language, with `{name}` placeholders filled."""
    table = TEXTS[resolve_locale(locale)]
    if key in table:
        return table[key].format(**params)
    return feed_text(locale, key, **params)


__all__ = ["TEXTS", "booking_type_label", "text"]
