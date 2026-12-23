"""Answer size and time limits of the safe HTTP client, seen through all three adapters."""

from __future__ import annotations

import asyncio
import gzip
import time
import traceback
from collections.abc import AsyncIterator, Callable

import httpx
import pytest

from rumbo.integrations import url_safety
from rumbo.integrations.llm.anthropic import AnthropicClient
from rumbo.integrations.llm.base import LLM_MAX_RESPONSE_BYTES
from rumbo.integrations.llm.gemini import GeminiClient
from rumbo.integrations.llm.openai_compatible import OpenAICompatibleClient
from rumbo.integrations.llm.types import (
    Completed,
    LlmError,
    LlmRequest,
    Message,
    TextDelta,
    Usage,
)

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
