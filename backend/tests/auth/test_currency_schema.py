import pytest
from pydantic import TypeAdapter, ValidationError

from rumbo.auth.schemas import CurrencyCode

_CURRENCY = TypeAdapter(CurrencyCode)


@pytest.mark.parametrize("code", ["EUR", "CHF", "THB", "XCG"])
def test_currency_code_accepts_active_iso_codes(code: str) -> None:
    assert _CURRENCY.validate_python(code) == code


@pytest.mark.parametrize("code", ["XYZ", "ANG", "EURO", "eur"])
def test_currency_code_rejects_non_iso_withdrawn_and_malformed(code: str) -> None:
    with pytest.raises(ValidationError):
        _CURRENCY.validate_python(code)
