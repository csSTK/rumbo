import json
import logging

import httpx
import pytest

from rumbo.integrations.geocoding import GeocodingError, MapTilerGeocoder
from rumbo.integrations.geocoding.base import valid_bbox
from rumbo.integrations.geocoding.maptiler import SEARCH_TYPES

KEY = "super-secret-maptiler-key"

CABO = {
    "id": "poi.123",
    "text": "Cabo da Roca",
    "place_name": "Cabo da Roca, Colares, Portugal",
    "center": [-9.5, 38.78],
    "place_type": ["poi"],
    "properties": {"categories": ["natural"]},
    "context": [{"id": "country.1", "text": "Portugal", "country_code": "pt"}],
}


def _geocoder(handler: httpx.MockTransport | None = None, **kw: object) -> MapTilerGeocoder:
    return MapTilerGeocoder(KEY, transport=handler, **kw)  # type: ignore[arg-type]


def _ok(features: list[dict[str, object]]) -> httpx.MockTransport:
    return httpx.MockTransport(lambda r: httpx.Response(200, json={"features": features}))


async def test_search_maps_features_to_places() -> None:
    results = await _geocoder(_ok([CABO])).search("cabo")
    assert len(results) == 1
    p = results[0]
    assert (p.name, p.longitude, p.latitude) == ("Cabo da Roca", -9.5, 38.78)
    assert p.address == "Cabo da Roca, Colares, Portugal"
    assert p.country_code == "PT"
    assert p.timezone == "Europe/Lisbon"
    assert p.category == "natural"
    assert p.external_ref == "maptiler:poi.123"


async def test_search_sends_key_query_and_proximity() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    await _geocoder(httpx.MockTransport(handler)).search("lisbon", near=(-9.1, 38.7))
    url = seen[0].url
    assert url.host == "api.maptiler.com"
    assert url.path == "/geocoding/lisbon.json"
    assert url.params["key"] == KEY
    assert url.params["proximity"] == "-9.1,38.7"


async def test_search_sends_explicit_types_including_poi() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    await _geocoder(httpx.MockTransport(handler)).search("kopenhagen zoo")
    types = seen[0].url.params["types"].split(",")
    assert "poi" in types
    assert {"country", "municipality", "locality", "address", "road", "postal_code"} <= set(types)


async def test_search_skips_features_without_country_or_point() -> None:
    no_country = {**CABO, "id": "poi.2", "context": []}
    no_point = {**CABO, "id": "poi.3", "center": None}
    results = await _geocoder(_ok([no_country, no_point, CABO])).search("x")
    assert [p.external_ref for p in results] == ["maptiler:poi.123"]


async def test_search_encodes_query_path_safely() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    await _geocoder(httpx.MockTransport(handler)).search("a/b?c#d")
    assert seen[0].url.raw_path.startswith(b"/geocoding/a%2Fb%3Fc%23d.json?")
    assert seen[0].url.params["key"] == KEY


@pytest.mark.parametrize("status", [401, 429, 500])
async def test_upstream_error_hides_key(status: int, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    transport = httpx.MockTransport(lambda r: httpx.Response(status, text=f"bad key={KEY}"))
    with pytest.raises(GeocodingError) as exc:
        await _geocoder(transport).search("x")
    assert KEY not in str(exc.value) and KEY not in repr(exc.value)
    assert KEY not in caplog.text


async def test_network_error_hides_key(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down", request=request)

    with pytest.raises(GeocodingError) as exc:
        await _geocoder(httpx.MockTransport(handler)).search("x")
    assert KEY not in str(exc.value) and KEY not in caplog.text
    assert exc.value.__cause__ is None


async def test_malformed_body_raises_geocoding_error() -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(200, content=b"not json"))
    with pytest.raises(GeocodingError):
        await _geocoder(transport).search("x")
    transport = httpx.MockTransport(lambda r: httpx.Response(200, content=json.dumps([]).encode()))
    with pytest.raises(GeocodingError):
        await _geocoder(transport).search("x")


def test_repr_does_not_leak_key() -> None:
    assert KEY not in repr(_geocoder())


def _with_bbox(bbox: object) -> dict[str, object]:
    return {**CABO, "bbox": bbox}


async def test_search_parses_feature_bbox() -> None:
    [p] = await _geocoder(_ok([_with_bbox([-9.6, 38.7, -9.4, 38.9])])).search("cabo")
    assert p.bbox == (-9.6, 38.7, -9.4, 38.9)


async def test_search_without_bbox_gives_none() -> None:
    [p] = await _geocoder(_ok([CABO])).search("cabo")
    assert p.bbox is None


@pytest.mark.parametrize(
    "bbox",
    [
        [-9.4, 38.7, -9.6, 38.9],  # min_lon > max_lon
        [-9.6, 38.9, -9.4, 38.7],  # min_lat > max_lat
        [-9.5, 38.7, -9.5, 38.9],  # zero width
        [-181, 38.7, -9.4, 38.9],  # lon out of range
        [-9.6, -91, -9.4, 38.9],  # lat out of range
        [-9.6, 38.7, -9.4],  # too short
        [-9.6, 38.7, -9.4, 38.9, 1, 2],  # 3D bbox
        ["a", 38.7, -9.4, 38.9],  # not numbers
        "bbox",
        {"a": 1},
    ],
)
async def test_search_drops_invalid_bbox_but_keeps_place(bbox: object) -> None:
    [p] = await _geocoder(_ok([_with_bbox(bbox)])).search("cabo")
    assert p.name == "Cabo da Roca"
    assert p.bbox is None


async def test_search_keeps_antimeridian_bbox() -> None:
    [p] = await _geocoder(_ok([_with_bbox([177.2, -17.0, -179.8, -16.0])])).search("suva")
    assert p.bbox == (177.2, -17.0, -179.8, -16.0)


def test_valid_bbox_crossing_only_when_allowed_and_not_wider_than_half_the_globe() -> None:
    fiji = [177.2, -17.0, -179.8, -16.0]
    assert valid_bbox(fiji) is None
    assert valid_bbox(fiji, allow_crossing=True) == tuple(fiji)
    assert valid_bbox([50, -1, -100, 1], allow_crossing=True) is None


def test_valid_bbox_rejects_non_finite_values() -> None:
    assert valid_bbox([float("nan"), 38.7, -9.4, 38.9]) is None
    assert valid_bbox([-9.6, 38.7, float("inf"), 38.9]) is None


async def test_search_sends_bbox_when_given_and_omits_it_otherwise() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    g = _geocoder(httpx.MockTransport(handler))
    await g.search("zoo", near=(12.57, 55.68), bbox=(12.45, 55.6, 12.7, 55.75))
    await g.search("zoo", near=(12.57, 55.68))
    assert seen[0].url.params["bbox"] == "12.45,55.6,12.7,55.75"
    assert "bbox" not in seen[1].url.params


async def test_search_settlement_scope_sends_restricted_types() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    await _geocoder(httpx.MockTransport(handler)).search("lis", scope="settlement")
    assert set(seen[0].url.params["types"].split(",")) == {
        "municipality",
        "municipal_district",
        "locality",
        "neighbourhood",
        "place",
        "joint_municipality",
        "joint_submunicipality",
    }


async def test_search_without_scope_keeps_full_types() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    await _geocoder(httpx.MockTransport(handler)).search("lis")
    assert seen[0].url.params["types"] == SEARCH_TYPES


async def test_search_sends_language_when_given() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    await _geocoder(httpx.MockTransport(handler)).search("munich", lang="de")
    await _geocoder(httpx.MockTransport(handler)).search("munich")
    assert seen[0].url.params["language"] == "de"
    assert "language" not in seen[1].url.params


async def test_search_ignores_malformed_language() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    await _geocoder(httpx.MockTransport(handler)).search("x", lang="de&key=evil")
    assert "language" not in seen[0].url.params


async def test_search_reads_relevance_and_settlement_flag() -> None:
    city = {**CABO, "id": "municipality.1", "place_type": ["municipality"], "relevance": 0.9}
    poi = {**CABO, "relevance": 0.7}
    bad = {**CABO, "id": "poi.9", "relevance": "high"}
    a, b, c = await _geocoder(_ok([city, poi, bad])).search("x")
    assert (a.importance, a.settlement) == (0.9, True)
    assert (b.importance, b.settlement) == (0.7, False)
    assert c.importance is None


async def test_settlement_feature_stores_its_place_type_as_category() -> None:
    city = {
        **CABO,
        "id": "municipality.1",
        "place_type": ["municipality"],
        "properties": {"categories": ["administrative"]},
    }
    poi = {**CABO, "properties": {"categories": ["natural"]}}
    no_cats = {**CABO, "id": "locality.2", "place_type": ["locality"], "properties": {}}
    a, b, c = await _geocoder(_ok([city, poi, no_cats])).search("x")
    assert (a.settlement, a.category) == (True, "municipality")
    assert (b.settlement, b.category) == (False, "natural")
    assert (c.settlement, c.category) == (True, "locality")


async def test_search_sends_spanish_and_french_language() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"features": []})

    geocoder = _geocoder(httpx.MockTransport(handler))
    await geocoder.search("madrid", lang="es")
    await geocoder.search("lyon", lang="fr")
    assert [r.url.params["language"] for r in seen] == ["es", "fr"]
