"""Answer size and time limits of the safe HTTP client, seen through all three adapters."""

from __future__ import annotations

import asyncio
import gzip
import json
import logging
import re
import time
import traceback
from collections.abc import AsyncIterator, Callable

import httpx
import pytest

from rumbo.integrations import url_safety
from rumbo.integrations.llm import base, gemini
from rumbo.integrations.llm.anthropic import AnthropicClient
from rumbo.integrations.llm.base import LLM_MAX_RESPONSE_BYTES
from rumbo.integrations.llm.gemini import GeminiClient
from rumbo.integrations.llm.openai_compatible import OpenAICompatibleClient
from rumbo.integrations.llm.types import (
    Completed,
    LlmError,
    LlmOutputError,
    LlmProviderError,
    LlmRequest,
    Message,
    TextDelta,
    Usage,
)

from . import test_anthropic, test_gemini, test_openai_compatible
from .contract import SECRET, AdapterHarness
from .test_anthropic import AnthropicHarness
from .test_gemini import GeminiHarness
from .test_openai_compatible import OpenAIHarness

HARNESSES: list[type[AdapterHarness]] = [OpenAIHarness, AnthropicHarness, GeminiHarness]


@pytest.fixture(params=HARNESSES)
def harness(request: pytest.FixtureRequest) -> AdapterHarness:
    return request.param()


def _request() -> LlmRequest:
    return LlmRequest(system="s", messages=[Message(role="user", content="hi")])


class _Slow(httpx.AsyncByteStream):
    """Yields ``parts`` with a pause before each one."""

    def __init__(self, parts: list[bytes], pause: float) -> None:
        self.parts, self.pause = parts, pause

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for part in self.parts:
            await asyncio.sleep(self.pause)
            yield part


def _drip(content_type: str) -> Callable[[httpx.Request], httpx.Response]:
    def handler(_request: httpx.Request) -> httpx.Response:
        headers = {"content-type": content_type}
        return httpx.Response(200, headers=headers, stream=_Slow([b" "] * 1000, 0.01))

    return handler


async def _consume(client: object, request: LlmRequest) -> list[object]:
    return [event async for event in client.stream(request)]  # type: ignore[attr-defined]


def _assert_clean(error: BaseException) -> None:
    assert error.__cause__ is None
    assert error.__context__ is None
    assert SECRET not in "".join(traceback.format_exception(error))


async def test_gzip_bomb_is_a_provider_error(
    harness: AdapterHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(url_safety, "MAX_RESPONSE_BYTES", 10_000)
    bomb = gzip.compress(b"A" * 1_000_000)

    def handler(_request: httpx.Request) -> httpx.Response:
        headers = {"content-type": "application/json", "content-encoding": "gzip"}
        return httpx.Response(200, headers=headers, stream=_Slow([bomb], 0))

    with pytest.raises(LlmError) as caught:
        await harness.client(handler).complete(_request())
    _assert_clean(caught.value)


async def test_oversized_stream_is_a_provider_error(
    harness: AdapterHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(url_safety, "MAX_STREAM_BYTES", 2_000)
    client = harness.client(lambda _r: harness.stream_text(["x" * 3_000], Usage()))
    with pytest.raises(LlmError) as caught:
        await _consume(client, _request())
    _assert_clean(caught.value)


async def test_drip_answer_ends_within_the_total_time(
    harness: AdapterHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(url_safety, "TOTAL_TIMEOUT_SECONDS", 0.1)
    client = harness.client(_drip("application/json"))
    with pytest.raises(LlmError) as caught:
        async with asyncio.timeout(4):
            await client.complete(_request())
    _assert_clean(caught.value)


async def test_drip_stream_ends_within_the_stream_total_time(
    harness: AdapterHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(url_safety, "STREAM_TOTAL_TIMEOUT_SECONDS", 0.1)
    client = harness.client(_drip("text/event-stream"))
    with pytest.raises(LlmError) as caught:
        async with asyncio.timeout(4):
            await _consume(client, _request())
    _assert_clean(caught.value)


async def test_stream_may_run_longer_than_a_non_streaming_call(
    harness: AdapterHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(url_safety, "TOTAL_TIMEOUT_SECONDS", 0.05)

    def handler(_request: httpx.Request) -> httpx.Response:
        whole = harness.stream_text(["Hel", "lo"], Usage(input_tokens=1, output_tokens=1))
        body = whole.content
        step = len(body) // 8 + 1
        parts = [body[i : i + step] for i in range(0, len(body), step)]
        return httpx.Response(200, headers=dict(whole.headers), stream=_Slow(parts, 0.02))

    events = await _consume(harness.client(handler), _request())
    assert "".join(e.text for e in events if isinstance(e, TextDelta)) == "Hello"
    assert isinstance(events[-1], Completed)


async def test_gzip_answer_within_the_limit_still_works(harness: AdapterHarness) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        whole = harness.text("Hello")
        headers = {"content-type": "application/json", "content-encoding": "gzip"}
        return httpx.Response(200, headers=headers, content=gzip.compress(whole.content))

    response = await harness.client(handler).complete(_request())
    assert response.text == "Hello"


@pytest.mark.parametrize(
    "build",
    [
        lambda: OpenAICompatibleClient(api_key="k", base_url="https://a.example/v1", model="m"),
        lambda: AnthropicClient(api_key="k"),
        lambda: GeminiClient(api_key="k", model="m"),
    ],
)
async def test_default_adapter_client_uses_the_llm_size_cap(
    build: Callable[[], object],
) -> None:
    client = build()
    assert client._http._transport.max_response_bytes == LLM_MAX_RESPONSE_BYTES  # type: ignore[attr-defined]
    await client.aclose()  # type: ignore[attr-defined]


@pytest.mark.parametrize(
    ("constant", "value", "body"),
    [
        ("MAX_EVENT_LINES", 10, b"data: x\n" * 50),
        ("MAX_EVENT_BYTES", 200, b'data: {"x":[' + b"{}," * 200 + b"{}]}\n\n"),
    ],
)
async def test_hostile_stream_event_is_a_provider_error(
    harness: AdapterHarness,
    monkeypatch: pytest.MonkeyPatch,
    constant: str,
    value: int,
    body: bytes,
) -> None:
    monkeypatch.setattr(url_safety, constant, value)

    def handler(_request: httpx.Request) -> httpx.Response:
        headers = {"content-type": "text/event-stream"}
        return httpx.Response(200, headers=headers, stream=_Slow([body], 0))

    with pytest.raises(LlmError) as caught:
        await _consume(harness.client(handler), _request())
    _assert_clean(caught.value)


async def test_other_tasks_run_and_the_deadline_acts_during_a_buffered_stream(
    harness: AdapterHarness, monkeypatch: pytest.MonkeyPatch
) -> None:
    whole = harness.stream_text(["a"] * 3000, Usage(input_tokens=1, output_tokens=1))
    ticks = 0

    async def tick() -> None:
        nonlocal ticks
        while True:
            await asyncio.sleep(0)
            ticks += 1

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers=dict(whole.headers), stream=_Slow([whole.content], 0))

    other = asyncio.create_task(tick())
    events = await _consume(harness.client(handler), _request())
    assert ticks >= len(whole.content) // (16 * 1024)
    assert isinstance(events[-1], Completed)

    monkeypatch.setattr(url_safety, "STREAM_TOTAL_TIMEOUT_SECONDS", 0.05)
    received = 0
    with pytest.raises(LlmError):
        async for _ in harness.client(handler).stream(_request()):
            received += 1
            if received % 500 == 1:
                time.sleep(0.03)  # noqa: ASYNC251 - a caller that is busy, not waiting
    other.cancel()
    assert received < 3000


# --- one cap for everything collected per answer (text, tool arguments, blocks) ----------

SMALL_CAP = 20_000
TOO_LARGE = "too large"
PIECE = "x" * 500


def _anthropic_events(blocks: list[tuple[dict[str, object], list[dict[str, object]]]]) -> bytes:
    """An Anthropic stream with one ``(content_block, deltas)`` pair per block."""
    whole = AnthropicHarness().stream_text([], Usage(input_tokens=1, output_tokens=1))
    events = whole.content.split(b"\n\n")[:-1]  # message_start, block, stop, delta, stop
    middle: list[tuple[str, dict[str, object]]] = []
    for index, (block, deltas) in enumerate(blocks):
        start = {"type": "content_block_start", "index": index, "content_block": block}
        middle.append(("content_block_start", start))
        for delta in deltas:
            data = {"type": "content_block_delta", "index": index, "delta": delta}
            middle.append(("content_block_delta", data))
    body = test_anthropic._sse(middle).content
    return events[0] + b"\n\n" + body + b"".join(e + b"\n\n" for e in events[-2:])


def _openai_events(deltas: list[dict[str, object]]) -> bytes:
    chunks = [test_openai_compatible._chunk([{"index": 0, "delta": d}]) for d in deltas]
    chunks.append(
        test_openai_compatible._chunk([{"index": 0, "delta": {}, "finish_reason": "stop"}])
    )
    return test_openai_compatible._sse(chunks).content


def _gemini_events(events: list[list[dict[str, object]]], **candidate: object) -> bytes:
    bodies = [test_gemini._body_of(parts, None, None) for parts in events]
    for body in bodies:
        body["candidates"][0].update(candidate)
    bodies.append(test_gemini._body_of([], "STOP", None))
    return test_gemini._sse(bodies).content


def answer_body(harness: AdapterHarness, text: list[str], calls: list[list[str]]) -> bytes:
    """A streamed answer: ``text`` pieces, then tool calls given as argument JSON pieces."""
    if isinstance(harness, OpenAIHarness):
        deltas: list[dict[str, object]] = [{"content": piece} for piece in text]
        for index, pieces in enumerate(calls):
            function = {"name": "f", "arguments": ""}
            start = {"index": index, "id": f"c{index}", "type": "function", "function": function}
            deltas.append({"tool_calls": [start]})
            deltas += [
                {"tool_calls": [{"index": index, "function": {"arguments": piece}}]}
                for piece in pieces
            ]
        return _openai_events(deltas)
    if isinstance(harness, AnthropicHarness):
        blocks: list[tuple[dict[str, object], list[dict[str, object]]]] = []
        if text:
            deltas = [{"type": "text_delta", "text": piece} for piece in text]
            blocks.append(({"type": "text", "text": ""}, deltas))
        for index, pieces in enumerate(calls):
            block = {"type": "tool_use", "id": f"c{index}", "name": "f", "input": {}}
            deltas = [{"type": "input_json_delta", "partial_json": p} for p in pieces]
            blocks.append((block, deltas))
        return _anthropic_events(blocks)
    # Gemini sends each call's arguments already parsed, in one event.
    events: list[list[dict[str, object]]] = [[{"text": piece}] for piece in text]
    events += [
        [{"functionCall": {"name": "f", "args": json.loads("".join(pieces) or "{}")}}]
        for pieces in calls
    ]
    return _gemini_events(events)


class _Tracked(httpx.AsyncByteStream):
    """An SSE body handed out event by event; records how far it was read and the close."""

    def __init__(self, body: bytes) -> None:
        self.parts = [part for part in re.split(rb"(?<=\n\n)|(?<=\r\n\r\n)", body) if part]
        self.sent = 0
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for part in self.parts:
            self.sent += 1
            yield part

    async def aclose(self) -> None:
        self.closed = True


async def _assert_too_large(harness: AdapterHarness, body: bytes) -> _Tracked:
    tracked = _Tracked(body)

    def handler(_request: httpx.Request) -> httpx.Response:
        headers = {"content-type": "text/event-stream"}
        return httpx.Response(200, headers=headers, stream=tracked)

    with pytest.raises(LlmProviderError, match=TOO_LARGE) as caught:
        await _consume(harness.client(handler), _request())
    _assert_clean(caught.value)
    return tracked


@pytest.fixture
def small_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(base, "LLM_MAX_COLLECTED_CHARS", SMALL_CAP)


@pytest.mark.usefixtures("small_cap")
@pytest.mark.parametrize(
    ("text", "calls"),
    [
        pytest.param([PIECE] * 100, [], id="text"),
        # One call's arguments over many events; not JSON, so parsing it would fail otherwise.
        pytest.param([], [["{"] + [PIECE] * 100], id="arguments"),
        pytest.param([], [["{}"]] * 200, id="many-calls"),
        pytest.param([PIECE] * 28, [['{"a":"', *[PIECE] * 28, '"}']], id="shared"),
    ],
)
async def test_collected_answer_above_the_cap_closes_the_stream(
    harness: AdapterHarness, text: list[str], calls: list[list[str]]
) -> None:
    if isinstance(harness, GeminiHarness) and calls and calls[0][0] == "{":
        calls = [['{"a":"' + PIECE + '"}']] * 100
    tracked = await _assert_too_large(harness, answer_body(harness, text, calls))
    assert tracked.closed
    assert tracked.sent < len(tracked.parts)


@pytest.mark.usefixtures("small_cap")
@pytest.mark.parametrize(
    ("block", "deltas"),
    [
        pytest.param(
            {"type": "thinking", "thinking": "", "signature": ""},
            [{"type": "thinking_delta", "thinking": PIECE}] * 100,
            id="thinking",
        ),
        pytest.param(
            {"type": "thinking", "thinking": "", "signature": ""},
            [{"type": "signature_delta", "signature": "s" * 25_000}],
            id="signature",
        ),
        pytest.param(
            {"type": "redacted_thinking", "data": "d" * 25_000}, [], id="redacted-thinking"
        ),
        pytest.param(
            {
                "type": "web_search_tool_result",
                "tool_use_id": "s",
                "content": [
                    {
                        "type": "web_search_result",
                        "url": "https://a.example",
                        "title": "t",
                        "encrypted_content": "e" * 25_000,
                    }
                ],
            },
            [],
            id="search-result",
        ),
        pytest.param(
            {"type": "text", "text": ""},
            [
                {
                    "type": "citations_delta",
                    "citation": {
                        "type": "web_search_result_location",
                        "url": "https://a.example",
                        "title": "t",
                        "cited_text": PIECE,
                        "encrypted_index": "i",
                    },
                }
            ]
            * 40,
            id="citations",
        ),
    ],
)
async def test_anthropic_counts_every_kept_block(
    block: dict[str, object], deltas: list[dict[str, object]]
) -> None:
    await _assert_too_large(AnthropicHarness(), _anthropic_events([(block, deltas)]))


@pytest.mark.usefixtures("small_cap")
@pytest.mark.parametrize(
    "grounding",
    [
        pytest.param({"webSearchQueries": ["q" * 25_000]}, id="queries"),
        pytest.param(
            {"groundingChunks": [{"web": {"uri": "https://a.example", "title": "t" * 25_000}}]},
            id="citations",
        ),
    ],
)
async def test_gemini_counts_grounding(grounding: dict[str, object]) -> None:
    body = _gemini_events([[{"text": "a"}]], groundingMetadata=grounding)
    await _assert_too_large(GeminiHarness(), body)


@pytest.mark.usefixtures("small_cap")
@pytest.mark.parametrize("kind", ["text", "tool_call"])
async def test_non_streamed_answer_above_the_cap_is_a_provider_error(
    harness: AdapterHarness, kind: str
) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        if kind == "text":
            return harness.text(PIECE * 100)
        return harness.tool_call("c", "f", {"a": PIECE * 100})

    with pytest.raises(LlmProviderError, match=TOO_LARGE) as caught:
        await harness.client(handler).complete(_request())
    _assert_clean(caught.value)


async def test_large_legitimate_answer_stays_below_the_cap(harness: AdapterHarness) -> None:
    # A draft at the 32,000 output tokens: 200,000 characters of comma-dense JSON, plus
    # thinking and a signature where the adapter has them.
    stop = {"n": "Cathedral", "k": "sight", "t": [9, 1], "m": 45}
    draft = json.dumps({"stops": [stop] * 4300}, separators=(",", ":"))
    assert 190_000 < len(draft) < 230_000
    assert 6 <= len(draft) / sum(draft.count(c) for c in ",{[") <= 8
    pieces = [draft[i : i + 20] for i in range(0, len(draft), 20)]
    if isinstance(harness, AnthropicHarness):
        thinking = [{"type": "thinking_delta", "thinking": "Day one, then two. " * 10}] * 500
        signature = {"type": "signature_delta", "signature": "s" * 20_000}
        body = _anthropic_events(
            [
                (
                    {"type": "thinking", "thinking": "", "signature": ""},
                    [*thinking, signature],
                ),
                ({"type": "text", "text": ""}, [{"type": "text_delta", "text": p} for p in pieces]),
            ]
        )
    elif isinstance(harness, GeminiHarness):
        signed = {"functionCall": {"name": "f", "args": {}}, "thoughtSignature": "c2ln" * 5_000}
        body = _gemini_events([*([{"text": p}] for p in pieces), [signed]])
    else:
        body = answer_body(harness, pieces, [])

    def handler(_request: httpx.Request) -> httpx.Response:
        headers = {"content-type": "text/event-stream"}
        return httpx.Response(200, headers=headers, content=body)

    events = await _consume(harness.client(handler), _request())
    done = events[-1]
    assert isinstance(done, Completed)
    assert done.response.text == draft


# --- values the SDKs let through unvalidated end in an LlmError --------------------------


def _reply(body: object) -> Callable[[httpx.Request], httpx.Response]:
    return lambda _r: httpx.Response(200, json=body)


def _sse_reply(body: bytes) -> Callable[[httpx.Request], httpx.Response]:
    headers = {"content-type": "text/event-stream"}
    return lambda _r: httpx.Response(200, headers=headers, content=body)


def _completion(message: object, **extra: object) -> dict[str, object]:
    choice = {"index": 0, "finish_reason": "stop", "message": message}
    return {"id": "c", "object": "chat.completion", "model": "m", "choices": [choice], **extra}


def _openai_call(field: str, value: object, *, missing: bool = False) -> dict[str, object]:
    function: dict[str, object] = {"name": "f", "arguments": "{}"}
    call: dict[str, object] = {"id": "c1", "type": "function", "function": function}
    target = call if field == "id" else function
    if missing:
        del target[field]
    else:
        target[field] = value
    return _completion({"role": "assistant", "content": None, "tool_calls": [call]})


async def _assert_llm_error(
    client: object, *, stream: bool, request: LlmRequest | None = None
) -> LlmError:
    with pytest.raises(LlmError) as caught:
        if stream:
            await _consume(client, request or _request())
        else:
            await client.complete(request or _request())  # type: ignore[attr-defined]
    _assert_clean(caught.value)
    return caught.value


@pytest.mark.parametrize("missing", [True, False], ids=["missing", "null"])
@pytest.mark.parametrize("field", ["id", "name"])
async def test_openai_tool_call_without_id_or_name_is_an_output_error(
    field: str, missing: bool
) -> None:
    client = OpenAIHarness().client(_reply(_openai_call(field, None, missing=missing)))
    error = await _assert_llm_error(client, stream=False)
    assert isinstance(error, LlmOutputError)


@pytest.mark.parametrize("missing", [True, False], ids=["missing", "null"])
async def test_openai_tool_call_without_arguments_has_none(missing: bool) -> None:
    client = OpenAIHarness().client(_reply(_openai_call("arguments", None, missing=missing)))
    response = await client.complete(_request())
    assert response.tool_calls[0].input == {}


@pytest.mark.parametrize(
    "body",
    [
        _openai_call("id", 5),
        _openai_call("name", ["f"]),
        _openai_call("arguments", 5),
        _openai_call("arguments", [1]),
        _openai_call("arguments", "[" * 9_000 + "]" * 9_000),
        _completion({"role": "assistant", "content": 5}),
        _completion({"role": "assistant", "content": ["a"]}),
        _completion({"role": "assistant", "tool_calls": 5}),
        _completion({"role": "assistant", "tool_calls": [{"id": "c", "type": "function"}]}),
        _completion(None),
        _completion({"role": "assistant", "content": "a"}, model=5),
        _completion({"role": "assistant", "content": "a"}, usage={"prompt_tokens": "x"}),
        {"choices": 5},
        "just a string",
    ],
)
async def test_openai_malformed_answer_is_an_llm_error(body: object) -> None:
    await _assert_llm_error(OpenAIHarness().client(_reply(body)), stream=False)


@pytest.mark.parametrize(
    "delta",
    [
        {"content": 5},
        {"content": ["a"]},
        {"tool_calls": 5},
        {"tool_calls": [{"index": 0, "id": 5}]},
        {"tool_calls": [{"index": 0, "function": {"name": 5}}]},
        {"tool_calls": [{"index": 0, "function": {"arguments": 5}}]},
        {"tool_calls": [{"index": 0, "function": {"arguments": [{"a": "b"}]}}]},
        {"tool_calls": [{"index": [], "function": {"name": "f"}}]},
        None,
    ],
)
async def test_openai_malformed_stream_is_an_llm_error(delta: object) -> None:
    body = _openai_events([delta])  # type: ignore[list-item]
    await _assert_llm_error(OpenAIHarness().client(_sse_reply(body)), stream=True)


@pytest.mark.parametrize("text", [None, 5, ["a"]])
async def test_openai_malformed_search_answer_is_an_llm_error(text: object) -> None:
    part = {"type": "output_text", "text": text, "annotations": []}
    item = {"type": "message", "id": "m", "role": "assistant", "content": [part]}
    body = {"id": "r", "object": "response", "model": "m", "output": [item]}
    request = _request().model_copy(update={"web_search": True})
    client = OpenAIHarness().search_client(_reply(body))
    await _assert_llm_error(client, stream=False, request=request)


def _anthropic_body(content: object, **extra: object) -> dict[str, object]:
    return {
        "id": "m",
        "type": "message",
        "role": "assistant",
        "model": "m",
        "content": content,
        "stop_reason": "end_turn",
        "usage": {"input_tokens": 1, "output_tokens": 1},
        **extra,
    }


@pytest.mark.parametrize(
    "body",
    [
        _anthropic_body(5),
        _anthropic_body([{"type": "text", "text": 5}]),
        _anthropic_body([{"type": "text", "text": None}]),
        _anthropic_body([{"type": "tool_use", "id": "c", "name": "f", "input": [1]}]),
        _anthropic_body([{"type": "tool_use", "id": None, "name": "f", "input": {}}]),
        _anthropic_body([], usage={"input_tokens": "x", "output_tokens": 1}),
        _anthropic_body([], usage=None),
        "just a string",
    ],
)
async def test_anthropic_malformed_answer_is_an_llm_error(body: object) -> None:
    await _assert_llm_error(AnthropicHarness().client(_reply(body)), stream=False)


@pytest.mark.parametrize(
    ("block", "delta"),
    [
        ("text", {"type": "text_delta", "text": 5}),
        ("text", {"type": "text_delta", "text": None}),
        ("text", {"type": "text_delta", "text": ["a"]}),
        ("thinking", {"type": "thinking_delta", "thinking": ["a"]}),
        ("thinking", {"type": "signature_delta", "signature": 5}),
        ("thinking", {"type": "signature_delta", "signature": None}),
        ("tool_use", {"type": "input_json_delta", "partial_json": 5}),
        ("tool_use", {"type": "input_json_delta", "partial_json": "[1]"}),
    ],
)
async def test_anthropic_malformed_stream_is_an_llm_error(
    block: str, delta: dict[str, object]
) -> None:
    start: dict[str, object] = {"type": block, "id": "c", "name": "f", "input": {}}
    start |= {"text": "", "thinking": "", "signature": ""}
    body = _anthropic_events([(start, [delta])])
    await _assert_llm_error(AnthropicHarness().client(_sse_reply(body)), stream=True)


@pytest.mark.parametrize("stream", [False, True], ids=["complete", "stream"])
@pytest.mark.parametrize(
    "candidate",
    [
        {"content": {"parts": [{"text": 5}]}},
        {"content": {"parts": [{"functionCall": {"name": "f", "args": [1]}}]}},
        {"content": {"parts": [{"functionCall": {"args": {}}}]}},
        {"groundingMetadata": {"groundingChunks": [{"web": {"uri": 5, "title": ["t"]}}]}},
        {"groundingMetadata": {"webSearchQueries": [5]}},
        {"content": 5},
    ],
)
async def test_gemini_malformed_answer_is_an_llm_error(
    candidate: dict[str, object], stream: bool
) -> None:
    body = {"candidates": [candidate]}
    handler = _sse_reply(test_gemini._sse([body]).content) if stream else _reply(body)
    await _assert_llm_error(GeminiHarness().client(handler), stream=stream)


# --- our own bugs surface as they are; a malformed answer leaves a log line --------------


def _broken(*_args: object, **_kwargs: object) -> object:
    raise ValueError("our bug")


@pytest.mark.parametrize("stream", [False, True], ids=["complete", "stream"])
@pytest.mark.parametrize("where", ["params", "sdk"])
async def test_error_while_building_the_request_is_not_the_providers(
    harness: AdapterHarness, where: str, stream: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return harness.text("never")

    client = harness.client(handler)
    if where == "sdk":  # inside the SDK, before anything is sent
        monkeypatch.setattr(client._http, "build_request", _broken)  # type: ignore[attr-defined]
    elif isinstance(harness, GeminiHarness):
        monkeypatch.setattr(gemini, "_params", _broken)
    else:
        monkeypatch.setattr(client, "_params", _broken)

    with pytest.raises(ValueError, match="our bug"):
        if stream:
            await _consume(client, _request())
        else:
            await client.complete(_request())
    assert not sent


MARKER = "private-model-content"


@pytest.mark.parametrize(
    ("adapter", "provider", "handler", "stream"),
    [
        pytest.param(
            OpenAIHarness,
            "openai",
            _reply(_completion({"role": "assistant", "content": MARKER}, model=[MARKER])),
            False,
            id="openai-complete",
        ),
        pytest.param(
            OpenAIHarness,
            "openai",
            _sse_reply(_openai_events([{"content": MARKER}, {"tool_calls": 5}])),
            True,
            id="openai-stream",
        ),
        pytest.param(
            AnthropicHarness,
            "anthropic",
            _reply(
                _anthropic_body([{"type": "tool_use", "id": "c", "name": "f", "input": MARKER}])
            ),
            False,
            id="anthropic-complete",
        ),
        pytest.param(
            AnthropicHarness,
            "anthropic",
            _sse_reply(
                _anthropic_events(
                    [
                        (
                            {"type": "tool_use", "id": "c", "name": "f", "input": {}},
                            [{"type": "input_json_delta", "partial_json": f'"{MARKER}"'}],
                        )
                    ]
                )
            ),
            True,
            id="anthropic-stream",
        ),
        pytest.param(
            GeminiHarness,
            "gemini",
            _reply({"candidates": [{"content": {"parts": [{"text": {MARKER: 1}}]}}]}),
            False,
            id="gemini-complete",
        ),
        pytest.param(
            GeminiHarness,
            "gemini",
            _sse_reply(
                test_gemini._sse(
                    [{"candidates": [{"content": {"parts": [{"text": {MARKER: 1}}]}}]}]
                ).content
            ),
            True,
            id="gemini-stream",
        ),
    ],
)
async def test_malformed_answer_logs_type_and_place_only(
    adapter: type[AdapterHarness],
    provider: str,
    handler: Callable[[httpx.Request], httpx.Response],
    stream: bool,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.WARNING)
    await _assert_llm_error(adapter().client(handler), stream=stream)
    [record] = [r for r in caplog.records if r.name == "rumbo.integrations.llm.base"]
    assert record.levelno == logging.WARNING
    assert re.fullmatch(
        rf"Unexpected AI answer from {provider}[\w-]*: \w*Error at \S+\.py:\d+",
        record.getMessage(),
    )
    assert record.exc_info is None
    assert MARKER not in caplog.text
    assert SECRET not in caplog.text
