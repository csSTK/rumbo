from rumbo.common.money import currency_exponent, format_minor


def test_exponents() -> None:
    assert currency_exponent("EUR") == 2
    assert currency_exponent("jpy") == 0
    assert currency_exponent("VND") == 0
    assert currency_exponent("KWD") == 3
    assert currency_exponent("CLF") == 4


def test_format_minor() -> None:
    assert format_minor(4550, "EUR") == "45.50"
    assert format_minor(5000, "JPY") == "5000"
    assert format_minor(1234, "KWD") == "1.234"
