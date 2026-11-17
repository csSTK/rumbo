import json
import logging

import httpx
import pytest

from rumbo.integrations.geocoding import GeocodingError, MapTilerGeocoder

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
