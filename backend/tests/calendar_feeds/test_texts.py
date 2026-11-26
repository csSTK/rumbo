import re

import pytest

from rumbo.bookings.models import BOOKING_TYPES
from rumbo.calendar_feeds.texts import TEXTS, booking_type_label, resolve_locale, text


def _placeholders(template: str) -> set[str]:
    return set(re.findall(r"\{(\w+)\}", template))


def test_en_and_de_have_the_same_keys() -> None:
    assert TEXTS["en"].keys() == TEXTS["de"].keys()


def test_en_and_de_use_the_same_placeholders() -> None:
    for key, template in TEXTS["en"].items():
        assert _placeholders(template) == _placeholders(TEXTS["de"][key]), key


def test_has_a_label_for_every_booking_type() -> None:
    for booking_type in BOOKING_TYPES:
        assert f"type.{booking_type}" in TEXTS["en"]


@pytest.mark.parametrize("locale", ["fr", "", None, "xx-YY"])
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
