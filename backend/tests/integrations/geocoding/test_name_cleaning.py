"""Provider names lose bidi and invisible characters; a name empty afterwards is dropped."""

import httpx

from rumbo.integrations.geocoding import MapTilerGeocoder
from tests.integrations.geocoding.test_maptiler import CABO
from tests.integrations.geocoding.test_photon import _hotel, _ok, _search


async def test_maptiler_cleans_names_and_drops_nameless_results() -> None:
    dirty = {**CABO, "text": "Cabo\u202e da\u200b Roca"}
    empty = {**CABO, "id": "poi.2", "text": "\u202e\u200b"}
    transport = httpx.MockTransport(
        lambda r: httpx.Response(200, json={"features": [dirty, empty]})
    )
    results = await MapTilerGeocoder("k", transport=transport).search("cabo")
    assert [p.name for p in results] == ["Cabo da Roca"]


async def test_photon_cleans_names_and_drops_nameless_results() -> None:
    dirty = _hotel(name="A&O\u202e Ber\u200blin")
    empty = _hotel(name="\u202e\u200b", osm_id=43)
    results = await _search(_ok([dirty, empty])).search("a&o")
    assert [p.name for p in results] == ["A&O Berlin"]
