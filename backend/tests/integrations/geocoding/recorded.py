"""Recorded MapTiler answers (2026-12-28, trimmed), served like the provider filters by type."""

import json
from pathlib import Path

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
