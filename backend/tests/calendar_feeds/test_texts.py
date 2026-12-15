import re

import pytest

from rumbo.bookings.models import BOOKING_TYPES
from rumbo.calendar_feeds.texts import TEXTS, booking_type_label, resolve_locale, text
from rumbo.common.locales import SUPPORTED_LOCALES


def _placeholders(template: str) -> set[str]:
    return set(re.findall(r"\{(\w+)\}", template))


def test_every_supported_locale_has_the_same_keys() -> None:
    for locale in SUPPORTED_LOCALES:
        assert TEXTS[locale].keys() == TEXTS["en"].keys(), locale


def test_every_locale_uses_the_same_placeholders() -> None:
    for locale in SUPPORTED_LOCALES:
        for key, template in TEXTS["en"].items():
            assert _placeholders(template) == _placeholders(TEXTS[locale][key]), (locale, key)


def test_french_puts_a_no_break_space_before_colons() -> None:
    for key, template in TEXTS["fr"].items():
        assert ": " not in template.replace("\u00a0: ", ""), key


def test_has_a_label_for_every_booking_type() -> None:
    for booking_type in BOOKING_TYPES:
        assert f"type.{booking_type}" in TEXTS["en"]


@pytest.mark.parametrize("locale", ["it", "", None, "xx-YY"])
def test_unknown_locale_falls_back_to_english(locale: str | None) -> None:
    assert resolve_locale(locale) == "en"
    assert text(locale, "back", place="Home") == "Back: Home"


@pytest.mark.parametrize("locale", ["de", "de-AT", "de_CH", "DE"])
def test_regional_german_locale_resolves_to_german(locale: str) -> None:
    assert text(locale, "back", place="Zuhause") == "Zurück: Zuhause"


def test_booking_type_label_is_translated_and_unknown_type_kept() -> None:
    assert booking_type_label("de", "flight") == "Flug"
    assert booking_type_label("en", "flight") == "Flight"
    assert booking_type_label("en", "gondola") == "gondola"


def test_placeholder_values_are_not_reinterpreted() -> None:
    assert text("en", "day", n=1, title="{n} {x}") == "Day 1: {n} {x}"


@pytest.mark.parametrize("locale", ["es", "es-MX", "es_ES", "ES"])
def test_regional_spanish_locale_resolves_to_spanish(locale: str) -> None:
    assert text(locale, "back", place="Casa") == "Regreso: Casa"


@pytest.mark.parametrize("locale", ["fr", "fr-CA", "fr_CH", "FR"])
def test_regional_french_locale_resolves_to_french(locale: str) -> None:
    assert text(locale, "back", place="Maison") == "Retour\u00a0: Maison"


def test_booking_type_label_in_spanish_and_french() -> None:
    assert booking_type_label("es", "flight") == "Vuelo"
    assert booking_type_label("fr", "flight") == "Vol"
    assert booking_type_label("es", "car_rental") == "Alquiler de coche"


def test_es_fr_wording_matches_the_frontend_catalogs() -> None:
    assert text("es", "start", place="X") == "Salida: X"
    assert text("es", "lodging", place="X") == "Estancia: X"
    assert text("fr", "start", place="X") == "Départ\u00a0: X"
    assert text("fr", "lodging", place="X") == "Séjour\u00a0: X"
    assert text("fr", "booking", type="Vol", provider="AF") == "Vol\u00a0: AF"
