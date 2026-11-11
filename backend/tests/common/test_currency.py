import pytest

from rumbo.common.currency import ISO_4217_ACTIVE_CODES


@pytest.mark.parametrize("code", ["EUR", "CHF", "THB", "USD", "XCG", "ZWG", "XAU", "XDR"])
def test_active_iso_codes_are_accepted(code: str) -> None:
    assert code in ISO_4217_ACTIVE_CODES


@pytest.mark.parametrize("code", ["XYZ", "XXX", "XTS", "XXL", "EURO", "ANG", "ZWL", "SLL", "CUC"])
def test_non_iso_and_withdrawn_codes_are_rejected(code: str) -> None:
    assert code not in ISO_4217_ACTIVE_CODES


def test_all_codes_are_three_uppercase_letters() -> None:
    assert all(
        len(code) == 3 and code.isalpha() and code.isupper() for code in ISO_4217_ACTIVE_CODES
    )
