import pytest

from rumbo.integrations.pois import PoiCategory, PoiServices
from rumbo.integrations.pois.services import parse_services

PARKING = PoiCategory.OVERNIGHT_PARKING
FIELDS = [
    ("water", "drinking_water"),
    ("water", "water_point"),
    ("dump_black", "sanitary_dump_station"),
    ("dump_black", "sanitary_dump_station:black_water"),
    ("dump_grey", "sanitary_dump_station:grey_water"),
    ("power", "power_supply"),
    ("toilets", "toilets"),
    ("showers", "shower"),
    ("fee", "fee"),
]


@pytest.mark.parametrize(("field", "key"), FIELDS)
def test_yes_and_no_map_to_true_and_false(field: str, key: str) -> None:
    assert getattr(parse_services({key: "yes"}, PARKING), field) is True
    assert getattr(parse_services({key: "No "}, PARKING), field) is False


@pytest.mark.parametrize(("field", "key"), FIELDS)
def test_unknown_values_are_none(field: str, key: str) -> None:
    assert getattr(parse_services({key: "maybe"}, PARKING), field) is None
    assert getattr(parse_services({key: ""}, PARKING), field) is None


def test_missing_tags_give_all_none() -> None:
    assert parse_services({}, PARKING) == PoiServices()
    assert parse_services({"tourism": "caravan_site", "name": "x"}, PARKING) == PoiServices()


def test_power_supply_plug_standard_implies_power() -> None:
    assert parse_services({"power_supply": "cee"}, PARKING).power is True
    assert parse_services({"power_supply": "Schuko"}, PARKING).power is True
    assert parse_services({"power_supply": "whatever"}, PARKING).power is None


def test_fee_values_other_than_yes_no_are_not_guessed() -> None:
    for value in ("donation", "interval", "5 EUR"):
        assert parse_services({"fee": value}, PARKING).fee is None


def test_dump_station_feature_implies_dump_and_specific_keys_win() -> None:
    s = parse_services({"amenity": "sanitary_dump_station"}, PoiCategory.DUMP_STATION)
    assert (s.dump_black, s.dump_grey) == (True, True)
    s = parse_services(
        {"amenity": "sanitary_dump_station", "sanitary_dump_station:grey_water": "no"},
        PoiCategory.DUMP_STATION,
    )
    assert (s.dump_black, s.dump_grey) == (True, False)


def test_generic_dump_tag_on_a_site_means_black_only() -> None:
    s = parse_services({"tourism": "caravan_site", "sanitary_dump_station": "yes"}, PARKING)
    assert (s.dump_black, s.dump_grey) == (True, None)
    s = parse_services({"tourism": "caravan_site", "sanitary_dump_station": "no"}, PARKING)
    assert s.dump_black is False


def test_water_point_feature_implies_water() -> None:
    for amenity in ("water_point", "drinking_water"):
        s = parse_services({"amenity": amenity}, PoiCategory.DUMP_STATION)
        assert s.water is True
    s = parse_services({"amenity": "water_point", "drinking_water": "no"}, PoiCategory.DUMP_STATION)
    assert s.water is False


def test_max_stay_is_stripped_and_capped() -> None:
    assert parse_services({"maxstay": " 3 nights "}, PARKING).max_stay == "3 nights"
    assert parse_services({"maxstay": "x" * 80}, PARKING).max_stay == "x" * 50
    assert parse_services({"maxstay": "  "}, PARKING).max_stay is None


@pytest.mark.parametrize("url", ["https://camp.example/x", "http://camp.example"])
def test_website_accepts_http_and_https(url: str) -> None:
    assert parse_services({"website": url}, PARKING).website == url


@pytest.mark.parametrize(
    "url",
    [
        "javascript:alert(1)",
        "/relative/path",
        "camp.example",
        "https://",
        "ftp://camp.example",
        "https://camp.example/" + "a" * 300,
        "https://[bad",
        "https://trusted.com@evil.example/",
        "https://user:pw@camp.example",
        "https://camp.example/a b",
        "https://camp.example/\tx",
        "https://camp.example/\nx",
        " https://camp.example/\x00",
    ],
)
def test_website_rejects_unsafe_values(url: str) -> None:
    assert parse_services({"website": url}, PARKING).website is None


def test_contact_website_is_the_fallback() -> None:
    tags = {"website": "javascript:x", "contact:website": "https://ok.example"}
    assert parse_services(tags, PARKING).website == "https://ok.example"


def test_categories_without_services_give_none() -> None:
    assert parse_services({"power_supply": "yes"}, PoiCategory.FUEL) is None
