import re
from datetime import date
from urllib.parse import urlparse

from rumbo.pois.emission_stickers import COUNTRY_STICKERS, StickerRequirement


def test_country_codes_are_uppercase_iso_alpha2() -> None:
    for code in COUNTRY_STICKERS:
        assert re.fullmatch(r"[A-Z]{2}", code), code


def test_info_links_are_https_urls_with_a_host() -> None:
    for code, info in COUNTRY_STICKERS.items():
        parsed = urlparse(info.info_url)
        assert parsed.scheme == "https", code
        assert parsed.netloc, code


def test_as_of_dates_are_not_in_the_future() -> None:
    today = date.today()
    for code, info in COUNTRY_STICKERS.items():
        assert isinstance(info.as_of, date), code
        assert info.as_of <= today, code


def test_germany_france_and_austria_are_present() -> None:
    for code in ("DE", "FR", "AT"):
        assert code in COUNTRY_STICKERS, code


def test_sticker_keys_are_lowercase_snake_case() -> None:
    for code, info in COUNTRY_STICKERS.items():
        assert re.fullmatch(r"^[a-z_]+$", info.sticker), code


def test_requirement_is_sticker_or_registration() -> None:
    for code, info in COUNTRY_STICKERS.items():
        assert isinstance(info.requirement, StickerRequirement), code


def test_germany_needs_the_green_sticker() -> None:
    info = COUNTRY_STICKERS["DE"]
    assert info.sticker == "umweltplakette"
    assert info.requirement is StickerRequirement.STICKER
