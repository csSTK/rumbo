"""Recorded MapTiler answers (2026-12-28, trimmed), served like the provider filters by type."""

import json
from pathlib import Path
from urllib.parse import unquote

import httpx

_FIXTURES = Path(__file__).parent / "fixtures"


def recorded(name: str) -> httpx.MockTransport:
    """Answer with the features of `fixtures/maptiler_<name>.json` whose type was asked for."""
    features = json.loads((_FIXTURES / f"maptiler_{name}.json").read_text())["features"]

    def handler(request: httpx.Request) -> httpx.Response:
        types = set(request.url.params["types"].split(","))
        return httpx.Response(
            200, json={"features": [f for f in features if types & set(f["place_type"])]}
        )

    return httpx.MockTransport(handler)


def recorded_queries(names: dict[str, str]) -> httpx.MockTransport:
    """Like `recorded`, with the answer chosen by the query text; other queries find nothing."""
    transports = {query: recorded(name) for query, name in names.items()}

    def handler(request: httpx.Request) -> httpx.Response:
        query = unquote(request.url.path.rsplit("/", 1)[-1].removesuffix(".json"))
        if query not in transports:
            return httpx.Response(200, json={"features": []})
        return transports[query].handler(request)

    return httpx.MockTransport(handler)
