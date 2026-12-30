import asyncio
import gc
import weakref

import httpx
import pytest
from pydantic import BaseModel

from rumbo.integrations.llm.base import (
    add_citation,
    finalize_response,
    start_call,
    watch_responses,
)
from rumbo.integrations.llm.types import (
    Citation,
    LlmOutputError,
    LlmRefusalError,
    LlmRequest,
    LlmResponse,
    LlmTruncatedError,
    TextPart,
    Usage,
)


@pytest.mark.parametrize(
    "url",
    [
        "https://user:pw@host.example/",
        "https://booking.com@evil.example/",
        "https://host.example:bad/x",
    ],
)
def test_add_citation_drops_urls_with_userinfo_or_bad_port(url: str) -> None:
    citations: list[Citation] = []
    add_citation(citations, url, "Title")
    assert citations == []


def test_add_citation_keeps_a_plain_https_url_once() -> None:
    citations: list[Citation] = []
    add_citation(citations, "https://host.example:8443/x", " T ")
    add_citation(citations, "https://host.example:8443/x", "T")
    assert [(c.url, c.title) for c in citations] == [("https://host.example:8443/x", "T")]


class _Out(BaseModel):
    a: int


def _resp(stop: str, text: str = "{}") -> LlmResponse:
    return LlmResponse(
        content=[TextPart(text=text)],
        stop_reason=stop,  # type: ignore[arg-type]
        usage=Usage(input_tokens=4, output_tokens=2, web_searches=2),
        model="m",
    )


@pytest.mark.parametrize(
    ("stop", "text", "error"),
    [
        ("refusal", "{}", LlmRefusalError),
        ("max_tokens", "{", LlmTruncatedError),
        ("end_turn", "not json", LlmOutputError),
    ],
)
def test_finalize_errors_carry_only_the_usage_counts(stop, text, error) -> None:  # type: ignore[no-untyped-def]
    request = LlmRequest(system="s", messages=[], response_schema=_Out, web_search=True)
    with pytest.raises(error) as exc:
        finalize_response(_resp(stop, text), request)
    assert exc.value.usage == Usage(input_tokens=4, output_tokens=2, web_searches=2)
    assert "not json" not in str(exc.value)


def test_add_citation_stops_at_a_fixed_number() -> None:
    citations: list[Citation] = []
    for i in range(500):
        add_citation(citations, f"https://example.com/{i}", "t")
    assert len(citations) == 200


class _Body:
    """Stands in for a response body; a plain object can be weakly referenced."""


async def _receive(http: httpx.AsyncClient, body: _Body) -> weakref.ref[_Body]:
    response = httpx.Response(200, request=httpx.Request("POST", "https://x.test/"))
    response.extensions["body"] = body
    for hook in http.event_hooks["response"]:
        await hook(response)
    return weakref.ref(body)


async def test_responses_of_a_call_are_released_when_it_ends() -> None:
    http = httpx.AsyncClient()
    watch_responses(http)
    refs: list[weakref.ref[_Body]] = []

    async def call() -> None:
        responses = start_call()
        refs.append(await _receive(http, _Body()))
        assert responses

    await call()
    gc.collect()
    assert refs[0]() is None  # still referenced through the context variable
    await http.aclose()


async def test_responses_are_released_after_an_error_and_a_cancel() -> None:
    http = httpx.AsyncClient()
    watch_responses(http)
    refs: list[weakref.ref[_Body]] = []

    async def failing() -> None:
        start_call()
        refs.append(await _receive(http, _Body()))
        raise RuntimeError("boom")

    async def hanging() -> None:
        start_call()
        refs.append(await _receive(http, _Body()))
        await asyncio.sleep(60)

    with pytest.raises(RuntimeError):
        await failing()
    task = asyncio.create_task(hanging())
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    gc.collect()
    assert [r() for r in refs] == [None, None]
    await http.aclose()


async def test_responses_are_released_when_a_stream_is_abandoned() -> None:
    http = httpx.AsyncClient()
    watch_responses(http)
    refs: list[weakref.ref[_Body]] = []

    async def stream():  # type: ignore[no-untyped-def]
        start_call()
        refs.append(await _receive(http, _Body()))
        yield "a"
        yield "b"

    gen = stream()
    assert await gen.__anext__() == "a"
    await gen.aclose()
    del gen
    gc.collect()
    assert refs[0]() is None
    await http.aclose()
