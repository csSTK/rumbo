import re
from urllib.parse import urlparse

from rumbo.pois.tolls import COUNTRY_TOLLS, TollType, countries_needing_tolls


def test_austria_and_switzerland_are_vignette_countries() -> None:
    assert COUNTRY_TOLLS["AT"].toll_type is TollType.VIGNETTE
    assert COUNTRY_TOLLS["CH"].toll_type is TollType.VIGNETTE


def test_portugal_is_distance_based() -> None:
    assert COUNTRY_TOLLS["PT"].toll_type is TollType.DISTANCE


def test_germany_has_no_passenger_car_toll() -> None:
    assert COUNTRY_TOLLS["DE"].toll_type is TollType.NONE


def test_toll_countries_have_an_https_info_link() -> None:
    for code, info in COUNTRY_TOLLS.items():
        assert len(code) == 2 and code.isupper()
        if info.toll_type is TollType.NONE:
            assert info.info_url is None
        else:
            assert info.info_url is not None and info.info_url.startswith("https://")


def test_filter_keeps_only_toll_countries_sorted_and_unique() -> None:
    assert countries_needing_tolls(["DE", "AT", "IT", "AT", "CH", "SE", "XX"]) == [
        "AT",
        "CH",
        "IT",
    ]


def test_filter_omits_countries_without_tolls() -> None:
    assert countries_needing_tolls(["DE", "SE"]) == []


def test_filter_on_empty_input() -> None:
    assert countries_needing_tolls([]) == []


def test_country_codes_are_uppercase_iso_alpha2() -> None:
    for code in COUNTRY_TOLLS:
        assert re.fullmatch(r"[A-Z]{2}", code), code


def test_toll_info_links_are_https_urls_with_a_host() -> None:
    for code, info in COUNTRY_TOLLS.items():
        if info.info_url is None:
            continue
        parsed = urlparse(info.info_url)
        assert parsed.scheme == "https", code
        assert parsed.netloc, code


def test_north_macedonia_and_bosnia_are_distance_tolled() -> None:
    assert COUNTRY_TOLLS["MK"].toll_type is TollType.DISTANCE
    assert COUNTRY_TOLLS["BA"].toll_type is TollType.DISTANCE


def test_moldova_is_a_vignette_country() -> None:
    assert COUNTRY_TOLLS["MD"].toll_type is TollType.VIGNETTE


def test_andorra_and_kosovo_have_no_toll() -> None:
    assert COUNTRY_TOLLS["AD"].toll_type is TollType.NONE
    assert COUNTRY_TOLLS["XK"].toll_type is TollType.NONE


def test_filter_includes_newly_tolled_countries() -> None:
    assert countries_needing_tolls(["XK", "AD", "BY", "MD", "MK", "BA"]) == [
        "BA",
        "BY",
        "MD",
        "MK",
    ]


def test_belarus_is_a_vignette_country_for_cars() -> None:
    # beltoll.by/ru/pay: vehicles up to 3.5 t pay a flat e-vignette (per-km only above 3.5 t).
    assert COUNTRY_TOLLS["BY"].toll_type is TollType.VIGNETTE


def test_bosnia_links_both_entity_operators() -> None:
    info = COUNTRY_TOLLS["BA"]
    assert info.info_url == "https://www.autoceste.ba"
    assert info.extra_urls == ("https://www.autoputevirs.com",)


def test_extra_urls_are_https_and_only_on_toll_countries() -> None:
    for code, info in COUNTRY_TOLLS.items():
        for url in info.extra_urls:
            assert urlparse(url).scheme == "https", code
        if info.toll_type is TollType.NONE:
            assert info.extra_urls == (), code


def test_moldova_and_belarus_apply_to_foreign_vehicles_only() -> None:
    assert COUNTRY_TOLLS["MD"].foreign_only is True
    assert COUNTRY_TOLLS["BY"].foreign_only is True


def test_other_tolls_apply_to_all_vehicles() -> None:
    assert COUNTRY_TOLLS["AT"].foreign_only is False
    assert COUNTRY_TOLLS["MK"].foreign_only is False
    assert COUNTRY_TOLLS["DE"].foreign_only is False
