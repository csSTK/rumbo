"""U+0000 and lone surrogates in API input are a 422, never a database 500."""

import pytest

from rumbo.common.text import has_unstorable_text, strip_unstorable_text

NEW = {"title": "Portugal", "travel_style": "road_trip"}


def test_detects_nul_and_lone_surrogates_in_nested_values() -> None:
    assert has_unstorable_text("a\x00b")
    assert has_unstorable_text({"a": [{"b": "x\ud800"}]})
    assert has_unstorable_text({"k\x00": "v"})
    assert not has_unstorable_text({"a": ["ok \U0001f600", 1, None]})


def test_strips_nul_and_lone_surrogates_but_keeps_valid_pairs() -> None:
    assert strip_unstorable_text({"a": ["x\x00y\udc00", 3], "k\x00": "\U0001f600"}) == {
        "a": ["xy", 3],
        "k": "\U0001f600",
    }


async def test_trip_title_with_nul_is_a_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.post("/api/trips", {**NEW, "title": "Port\x00ugal"})
    assert r.status_code == 422, r.text
    assert r.json()["code"] == "validation_error"
    assert r.headers["referrer-policy"] == "no-referrer"


async def test_nested_nul_in_json_is_a_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.post("/api/trips", {**NEW, "notes": ["x\x00"]})
    assert r.status_code == 422, r.text


@pytest.mark.parametrize("escape", [r"\ud800", r"\udc00", r"\uD800xA", r"\u0000"])
async def test_escaped_unstorable_text_in_raw_body_is_a_422(make_actor, escape) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = ('{"title": "P' + escape + '", "travel_style": "road_trip"}').encode()
    r = await a.client.post(
        "/api/trips", content=body, headers={**a._headers(), "content-type": "application/json"}
    )
    assert r.status_code == 422, r.text


async def test_escaped_backslash_followed_by_u0000_text_is_fine(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = rb'{"title": "P\\u0000", "travel_style": "road_trip"}'
    r = await a.client.post(
        "/api/trips", content=body, headers={**a._headers(), "content-type": "application/json"}
    )
    assert r.status_code == 201, r.text


async def test_valid_surrogate_pair_escape_is_accepted(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = rb'{"title": "Sun \ud83d\ude00", "travel_style": "road_trip"}'
    r = await a.client.post(
        "/api/trips", content=body, headers={**a._headers(), "content-type": "application/json"}
    )
    assert r.status_code == 201, r.text


async def test_nul_in_query_string_is_a_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.get("/api/trips?x=a%00b")
    assert r.status_code == 422, r.text


async def test_vnd_api_json_body_with_nul_is_a_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = rb'{"title": "P\u0000", "travel_style": "road_trip"}'
    r = await a.client.post(
        "/api/trips",
        content=body,
        headers={**a._headers(), "content-type": "Application/Vnd.Api+JSON; charset=utf-8"},
    )
    assert r.status_code == 422, r.text


async def test_body_over_the_scan_cap_is_replayed_intact() -> None:
    from rumbo.common.nul_text import _MAX_SCAN_BYTES, UnstorableTextMiddleware

    chunk = b"x" * (1024 * 1024)
    chunks = [chunk] * (_MAX_SCAN_BYTES // len(chunk) + 2)
    incoming = [
        {"type": "http.request", "body": c, "more_body": i < len(chunks) - 1}
        for i, c in enumerate(chunks)
    ]
    seen = bytearray()

    async def app(scope, receive, send):  # type: ignore[no-untyped-def]
        while True:
            m = await receive()
            seen.extend(m.get("body", b""))
            if not m.get("more_body"):
                return

    async def receive():  # type: ignore[no-untyped-def]
        return incoming.pop(0)

    async def send(_m):  # type: ignore[no-untyped-def]
        raise AssertionError("must not answer")

    scope = {
        "type": "http",
        "path": "/api/trips",
        "query_string": b"",
        "headers": [(b"content-type", b"application/json")],
    }
    await UnstorableTextMiddleware(app)(scope, receive, send)  # type: ignore[arg-type]
    assert bytes(seen) == chunk * len(chunks)
