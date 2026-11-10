"""Minor-unit handling for money amounts (ISO 4217 exponents).

Keep this table identical to `frontend/src/shared/money.ts`.
"""

_ZERO = "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF"
_THREE = "BHD IQD JOD KWD LYD OMR TND"
_FOUR = "CLF UYW"

EXPONENTS: dict[str, int] = {
    **dict.fromkeys(_ZERO.split(), 0),
    **dict.fromkeys(_THREE.split(), 3),
    **dict.fromkeys(_FOUR.split(), 4),
}


def currency_exponent(currency: str) -> int:
    return EXPONENTS.get(currency.strip().upper(), 2)


def format_minor(minor: int, currency: str) -> str:
    """A minor amount as a plain decimal string: 4550 EUR -> "45.50", 5000 JPY -> "5000"."""
    exp = currency_exponent(currency)
    return f"{minor / 10**exp:.{exp}f}"
