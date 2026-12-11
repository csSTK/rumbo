"""UI languages the backend knows (user setting, mail, push and AI texts)."""

from typing import Literal, get_args

Locale = Literal["en", "de", "es", "fr"]
SUPPORTED_LOCALES: tuple[Locale, ...] = get_args(Locale)
DEFAULT_LOCALE: Locale = "en"


def resolve_locale(value: str | None) -> Locale:
    """Map a language tag ('fr-CA', 'es_MX', 'DE') to a supported locale; unknown gives 'en'."""
    if not value:
        return DEFAULT_LOCALE
    base = value.strip().lower().replace("_", "-").split("-", 1)[0]
    for locale in SUPPORTED_LOCALES:
        if locale == base:
            return locale
    return DEFAULT_LOCALE
