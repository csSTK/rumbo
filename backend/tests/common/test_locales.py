import pytest

from rumbo.common.locales import SUPPORTED_LOCALES, resolve_locale


def test_supported_locales_are_en_de_es_fr() -> None:
    assert SUPPORTED_LOCALES == ("en", "de", "es", "fr")


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("fr-CA", "fr"),
        ("es-MX", "es"),
        ("es_MX", "es"),
        ("DE", "de"),
        ("de-AT", "de"),
        ("en-GB", "en"),
        ("pt", "en"),
        ("xx", "en"),
        ("", "en"),
        (None, "en"),
    ],
)
def test_resolve_locale(value: str | None, expected: str) -> None:
    assert resolve_locale(value) == expected
