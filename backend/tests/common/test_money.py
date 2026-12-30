import pytest

from rumbo.assistant.tools.proposals import format_amount
from rumbo.bookings.extraction import _price_minor
from rumbo.common.money import format_minor


@pytest.mark.parametrize(
    ("price", "currency", "minor"),
    [
        ("1500000", "VND", 1_500_000),
        ("5000", "CLP", 5000),
        ("45000", "CLP", 45000),
        ("20000", "XOF", 20000),
        ("1.250", "KWD", 1250),
        ("1.234", "KWD", 1234),
        ("12.50", "EUR", 1250),
        ("5000", "RSD", 500000),
    ],
)
def test_extraction_price_uses_iso_exponent(price: str, currency: str, minor: int) -> None:
    notes: list = []
    assert _price_minor(price, currency, notes) == (minor, currency)
    assert notes == []


@pytest.mark.parametrize(
    ("minor", "currency", "text"),
    [
        (1_500_000, "VND", "1500000"),
        (5000, "CLP", "5000"),
        (1234, "KWD", "1.234"),
        (1250, "EUR", "12.50"),
    ],
)
def test_format_amount_uses_iso_exponent(minor: int, currency: str, text: str) -> None:
    assert format_amount(minor, currency) == text
    assert format_minor(minor, currency) == text
