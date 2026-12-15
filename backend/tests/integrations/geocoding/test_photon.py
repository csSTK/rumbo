from typing import Any
from urllib.parse import parse_qs

import httpx
import pytest

from rumbo.config import Settings
from rumbo.integrations.geocoding import GeocodingError
from rumbo.integrations.geocoding.photon import (
    ACCOMMODATION_TYPES,
    PhotonAccommodationSearch,
    get_accommodation_search,
)

HOTEL: dict[str, Any] = {
    "type": "Feature",
    "geometry": {"type": "Point", "coordinates": [13.4, 52.52]},
    "properties": {
        "osm_id": 42,
        "osm_type": "N",
        "osm_key": "tourism",
        "osm_value": "hotel",
        "name": "A&O Berlin Mitte",
        "street": "Köpenicker Str.",
        "housenumber": "1",
        "postcode": "10179",
        "city": "Berlin",
        "countrycode": "DE",
    },
}


def _hotel(**props: object) -> dict[str, object]:
    merged = {**HOTEL["properties"], **props}
    return {**HOTEL, "properties": {k: v for k, v in merged.items() if v is not None}}


def _search(handler: object) -> PhotonAccommodationSearch:
    return PhotonAccommodationSearch(
        "https://photon.test",
        transport=httpx.MockTransport(handler),  # type: ignore[arg-type]
    )


def _ok(features: list[dict[str, object]], seen: list[httpx.Request] | None = None):  # type: ignore[no-untyped-def]
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return httpx.Response(200, json={"type": "FeatureCollection", "features": features})

    return handler


async def test_maps_features_to_places_with_osm_ref() -> None:
    [p] = await _search(_ok([HOTEL])).search("a&o")
    assert (p.name, p.longitude, p.latitude) == ("A&O Berlin Mitte", 13.4, 52.52)
    assert p.external_ref == "osm:node/42"
    assert p.country_code == "DE"
    assert p.timezone == "Europe/Berlin"
    assert p.category == "hotel"
    assert p.address == "Köpenicker Str. 1, 10179 Berlin"


async def test_way_and_relation_refs() -> None:
    way, rel = _hotel(osm_type="W", osm_id=7), _hotel(osm_type="R", osm_id=8)
    refs = [p.external_ref for p in await _search(_ok([way, rel])).search("x")]
    assert refs == ["osm:way/7", "osm:relation/8"]


async def test_request_sends_query_bias_limit_lang_and_type_filter() -> None:
    seen: list[httpx.Request] = []
    await _search(_ok([], seen)).search("a&o", near=(13.4, 52.5), lang="de", limit=5)
    req = seen[0]
    assert req.url.path == "/api"
    q = parse_qs(req.url.query.decode())
    assert q["q"] == ["a&o"]
    assert q["lat"] == ["52.5"] and q["lon"] == ["13.4"]
    assert q["limit"][0].isdigit() and int(q["limit"][0]) >= 5
    assert q["lang"] == ["de"]
    assert sorted(q["osm_tag"]) == sorted(f"tourism:{t}" for t in ACCOMMODATION_TYPES)
    assert {"hotel", "hostel", "guest_house", "camp_site", "alpine_hut"} <= set(ACCOMMODATION_TYPES)


async def test_french_lang_is_sent_to_photon() -> None:
    seen: list[httpx.Request] = []
    await _search(_ok([], seen)).search("x", lang="fr")
    assert parse_qs(seen[0].url.query.decode())["lang"] == ["fr"]


# Photon has no Spanish names: es (and other unsupported languages) use its English default.
async def test_unsupported_lang_falls_back_to_english() -> None:
    for lang in ("es", "it", None):
        seen: list[httpx.Request] = []
        await _search(_ok([], seen)).search("x", lang=lang)
        assert parse_qs(seen[0].url.query.decode())["lang"] == ["en"]


async def test_drops_features_of_other_types_and_malformed() -> None:
    features: list[object] = [
        _hotel(osm_key="amenity", osm_value="cafe"),
        _hotel(name=None),
        _hotel(countrycode=None),
        {**HOTEL, "geometry": {"coordinates": [999, 52]}},
        "junk",
        HOTEL,
    ]
    results = await _search(_ok(features)).search("x")  # type: ignore[arg-type]
    assert [p.external_ref for p in results] == ["osm:node/42"]


async def test_empty_result() -> None:
    assert await _search(_ok([])).search("zzz") == []


async def test_blank_query_makes_no_request() -> None:
    seen: list[httpx.Request] = []
    assert await _search(_ok([], seen)).search("   ") == []
    assert seen == []


async def test_timeout_maps_to_geocoding_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(GeocodingError):
        await _search(handler).search("x")


@pytest.mark.parametrize("status", [500, 502, 503, 429])
async def test_error_status_maps_to_geocoding_error(status: int) -> None:
    with pytest.raises(GeocodingError):
        await _search(lambda r: httpx.Response(status)).search("x")


async def test_invalid_body_maps_to_geocoding_error() -> None:
    with pytest.raises(GeocodingError):
        await _search(lambda r: httpx.Response(200, json={"nope": 1})).search("x")
    with pytest.raises(GeocodingError):
        await _search(lambda r: httpx.Response(200, text="<html>")).search("x")


def test_factory_returns_none_without_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PHOTON_URL", raising=False)
    assert get_accommodation_search(Settings(_env_file=None)) is None


def test_factory_builds_adapter_from_config(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PHOTON_URL", "http://photon:2322")
    assert isinstance(
        get_accommodation_search(Settings(_env_file=None)),
        PhotonAccommodationSearch,
    )
