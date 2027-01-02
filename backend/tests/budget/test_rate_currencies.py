"""The frontend's list of convertible currencies is the backend's conversion allow-list."""

import re
from pathlib import Path

from rumbo.budget.fx import MINOR_UNIT_EXPONENTS
from rumbo.common.currency import ISO_4217_ACTIVE_CODES

SOURCE = Path(__file__).resolve().parents[3] / "frontend" / "src" / "shared" / "rateCurrencies.ts"


def _frontend_codes() -> list[str]:
    text = SOURCE.read_text()
    block = text[text.index("RATE_CURRENCIES") :]
    block = block[block.index("= [") : block.index("\n]")]
    return re.findall(r"'([A-Z]{3})'", block)


def test_frontend_rate_currencies_equal_the_backend_allow_list() -> None:
    codes = _frontend_codes()
    assert len(codes) == len(set(codes))
    assert set(codes) == set(MINOR_UNIT_EXPONENTS) - {"BGN"}


def test_every_frontend_rate_currency_is_accepted_as_input() -> None:
    assert set(_frontend_codes()) <= ISO_4217_ACTIVE_CODES
