"""Anthropic adapter: the shared contract suite plus Anthropic-specific request checks."""

from __future__ import annotations

import base64
import json
from typing import Any

import httpx
import pytest

from rumbo.integrations.llm.anthropic import DEFAULT_MODEL, WEB_SEARCH_TOOL, AnthropicClient
from rumbo.integrations.llm.types import (
    Completed,
    DocumentPart,
    ImagePart,
    LlmAuthError,
    LlmConnectionError,
    LlmError,
    LlmProviderError,
    LlmQuotaError,
    LlmRateLimitError,
    LlmRequest,
    LlmRequestError,
    Message,
    OpaquePart,
    TextPart,
    ToolResultPart,
    ToolSpec,
    ToolUsePart,
    Usage,
)
from rumbo.integrations.url_safety import create_safe_client

from .contract import (
    IMAGE_B64,
    IMAGE_BYTES,
    SECRET,
    AdapterHarness,
    Answer,
    Handler,
    LlmClientContract,
    WebSearchContract,
    check_image_bytes_never_leak,
    check_image_rejection_is_unsupported_input,
)

PUBLIC_IP = "93.184.216.34"
MODEL = DEFAULT_MODEL


async def _public_resolver(host: str, port: int) -> list[str]:
    return [PUBLIC_IP]


def _json(status: int, body: dict[str, object], **headers: str) -> httpx.Response:
    # retry-after-ms keeps the SDK's single retry instant in tests
    return httpx.Response(status, json=body, headers={"retry-after-ms": "1", **headers})


def _usage(usage: Usage | None) -> dict[str, int]:
    u = usage or Usage(input_tokens=1, output_tokens=1)
    return {
        "input_tokens": u.input_tokens,
        "output_tokens": u.output_tokens,
        "cache_read_input_tokens": u.cache_read_tokens,
        "cache_creation_input_tokens": u.cache_write_tokens,
    }


def _message(content: list[Any], stop: str, usage: Usage | None) -> httpx.Response:
    return _json(
        200,
        {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": MODEL,
            "content": content,
            "stop_reason": stop,
            "stop_sequence": None,
            "usage": _usage(usage),
        },
    )


def _sse(events: list[tuple[str, dict[str, object]]]) -> httpx.Response:
    body = "".join(f"event: {n}\ndata: {json.dumps(d)}\n\n" for n, d in events)
    return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})


class AnthropicHarness(AdapterHarness):
    expected_host = "api.anthropic.com"
    final_events = 3
    complete_streams = True
    invalid_event = "event: message_start\ndata: {not json\n\n"

    def client(self, handler: Handler, *, api_key: str = SECRET) -> AnthropicClient:
        http = create_safe_client(
            allow_private=False, resolver=_public_resolver, inner=httpx.MockTransport(handler)
        )
        return AnthropicClient(api_key=api_key, http_client=http)

    def text(
        self, text: str, *, stop: str = "end_turn", usage: Usage | None = None
    ) -> httpx.Response:
        return _message([{"type": "text", "text": text}], stop, usage)

    def tool_call(self, call_id: str, name: str, args: dict[str, object]) -> httpx.Response:
        block = {"type": "tool_use", "id": call_id, "name": name, "input": args}
        return _message([block], "tool_use", None)

    def refusal(self) -> httpx.Response:
        return _message([], "refusal", None)

    def partial_stream(self, text: str) -> tuple[httpx.Response, Usage]:
        block = {"type": "text", "text": ""}
        events = [
            _message_start(),
            *_deltas(block, [{"type": "text_delta", "text": text}], 0),
        ]
        return _sse(events), Usage(input_tokens=5, output_tokens=1)

    def stream_text(self, chunks: list[str], usage: Usage) -> httpx.Response:
        events: list[tuple[str, dict[str, object]]] = [
            (
                "message_start",
                {
                    "type": "message_start",
                    "message": {
                        "id": "msg_1",
                        "type": "message",
                        "role": "assistant",
                        "model": MODEL,
                        "content": [],
                        "stop_reason": None,
                        "stop_sequence": None,
                        "usage": {**_usage(usage), "output_tokens": 1},
                    },
                },
            ),
            (
                "content_block_start",
                {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": {"type": "text", "text": ""},
                },
            ),
        ]
        for chunk in chunks:
            events.append(
                (
                    "content_block_delta",
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "text_delta", "text": chunk},
                    },
                )
            )
        events += [
            ("content_block_stop", {"type": "content_block_stop", "index": 0}),
            (
                "message_delta",
                {
                    "type": "message_delta",
                    "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                    "usage": {"output_tokens": usage.output_tokens},
                },
            ),
            ("message_stop", {"type": "message_stop"}),
        ]
        return _sse(events)

    def error(self, kind: str) -> httpx.Response:
        match kind:
            case "auth":
                status, etype, msg = 401, "authentication_error", "invalid x-api-key"
            case "rate":
                status, etype, msg = 429, "rate_limit_error", "slow down"
            case "quota":
                status, etype, msg = (
                    400,
                    "invalid_request_error",
                    "Your credit balance is too low to access the Anthropic API.",
                )
            case _:
                status, etype, msg = 500, "api_error", "boom"
        return _json(status, {"type": "error", "error": {"type": etype, "message": msg}})

    def search_client(self, handler: Handler) -> AnthropicClient:
        return self.client(handler)

    def search_reply(
        self, text: str, sources: list[tuple[str, str]], searches: int
    ) -> httpx.Response:
        content: list[Any] = [
            {
                "type": "server_tool_use",
                "id": "srvtoolu_1",
                "name": "web_search",
                "input": {"query": "q"},
            },
            {
                "type": "web_search_tool_result",
                "tool_use_id": "srvtoolu_1",
                "content": [
                    {
                        "type": "web_search_result",
                        "url": url,
                        "title": title,
                        "encrypted_content": "enc",
                        "page_age": None,
                    }
                    for url, title in sources
                ],
            },
            {
                "type": "text",
                "text": text,
                "citations": [
                    {
                        "type": "web_search_result_location",
                        "url": url,
                        "title": title,
                        "cited_text": "...",
                        "encrypted_index": "idx",
                    }
                    for url, title in sources
                ],
            },
        ]
        usage = {**_usage(None), "server_tool_use": {"web_search_requests": searches}}
        return _json(
            200,
            {
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": MODEL,
                "content": content,
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": usage,
            },
        )


class TestAnthropicContract(LlmClientContract, WebSearchContract):
    @pytest.fixture
    def harness(self) -> AdapterHarness:
        return AnthropicHarness()


def _body(request: httpx.Request) -> Any:
    return json.loads(request.content)


async def _capture(request: LlmRequest) -> httpx.Request:
    seen: list[httpx.Request] = []
    harness = AnthropicHarness()
    reply = '{"city": "Faro", "days": 1}' if request.response_schema else "ok"

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.text(reply)

    await harness.client(handler).complete(request)
    return seen[0]


def _plain(**kw: Any) -> LlmRequest:
    base: dict[str, Any] = {
        "system": "Static system prompt.",
        "messages": [Message(role="user", content="Trip data and request")],
    }
    return LlmRequest(**{**base, **kw})


async def test_default_model_is_opus_5_5() -> None:
    assert DEFAULT_MODEL == "claude-opus-5-5"
    body = _body(await _capture(_plain()))
    assert body["model"] == "claude-opus-5-5"


async def test_refusal_fallback_is_enabled_on_every_call() -> None:
    request = await _capture(_plain())
    assert _body(request)["fallbacks"] == "default"
    assert "server-side-fallback-2026-07-01" in request.headers["anthropic-beta"]


async def test_check_connection_also_uses_the_fallback() -> None:
    seen: list[httpx.Request] = []
    harness = AnthropicHarness()

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.text("ok")

    await harness.client(handler).check_connection()
    assert _body(seen[0])["fallbacks"] == "default"
    assert _body(seen[0])["max_tokens"] <= 32


async def test_system_prompt_has_cache_breakpoint_and_dynamic_content_follows() -> None:
    body = _body(await _capture(_plain()))
    assert body["system"] == [
        {"type": "text", "text": "Static system prompt.", "cache_control": {"type": "ephemeral"}}
    ]
    assert body["messages"] == [{"role": "user", "content": "Trip data and request"}]


async def test_thinking_is_never_sent_and_effort_is_the_control() -> None:
    body = _body(await _capture(_plain(effort="medium")))
    assert "thinking" not in body
    assert body["output_config"] == {"effort": "medium"}


async def test_no_output_config_without_effort_or_schema() -> None:
    assert "output_config" not in _body(await _capture(_plain()))


async def test_structured_output_sends_json_schema_format() -> None:
    body = _body(await _capture(_plain(response_schema=Answer)))
    fmt = body["output_config"]["format"]
    assert fmt["type"] == "json_schema"
    assert set(fmt["schema"]["properties"]) == {"city", "days"}
    assert fmt["schema"]["additionalProperties"] is False


async def test_tools_are_sent_as_anthropic_tools() -> None:
    tool = ToolSpec(name="t", description="d", input_schema={"type": "object", "properties": {}})
    body = _body(await _capture(_plain(tools=[tool])))
    assert body["tools"] == [
        {"name": "t", "description": "d", "input_schema": {"type": "object", "properties": {}}}
    ]


async def test_tool_loop_messages_and_opaque_thinking_round_trip() -> None:
    thinking = {"type": "thinking", "thinking": "hmm", "signature": "sig"}
    messages = [
        Message(role="user", content="go"),
        Message(
            role="assistant",
            content=[
                OpaquePart(provider="anthropic", data=thinking),
                OpaquePart(provider="gemini", data={"other": 1}),
                TextPart(text="calling"),
                ToolUsePart(id="c1", name="t", input={"a": 1}),
            ],
        ),
        Message(role="user", content=[ToolResultPart(tool_use_id="c1", content="42")]),
    ]
    body = _body(await _capture(_plain(messages=messages)))
    sent = body["messages"]
    assert sent[1]["content"] == [
        thinking,
        {"type": "text", "text": "calling"},
        {"type": "tool_use", "id": "c1", "name": "t", "input": {"a": 1}},
    ]
    assert sent[2]["content"][0]["tool_use_id"] == "c1"


async def test_response_thinking_block_becomes_opaque_part() -> None:
    harness = AnthropicHarness()
    blocks = [
        {"type": "thinking", "thinking": "hmm", "signature": "sig"},
        {"type": "text", "text": "answer"},
    ]
    client = harness.client(lambda _r: _message(blocks, "end_turn", None))
    response = await client.complete(_plain())
    assert response.text == "answer"
    assert response.content[0] == OpaquePart(
        provider="anthropic", data={"type": "thinking", "thinking": "hmm", "signature": "sig"}
    )


async def test_requests_are_ip_pinned_through_the_safe_client() -> None:
    request = await _capture(_plain())
    assert request.url.host == PUBLIC_IP
    assert request.headers["host"] == "api.anthropic.com"
    assert request.headers["x-api-key"] == SECRET


async def test_private_destination_is_blocked_before_any_request() -> None:
    called: list[httpx.Request] = []

    async def private(host: str, port: int) -> list[str]:
        return ["10.0.0.5"]

    def handler(r: httpx.Request) -> httpx.Response:
        called.append(r)
        return httpx.Response(200)

    http = create_safe_client(
        allow_private=False, resolver=private, inner=httpx.MockTransport(handler)
    )
    client = AnthropicClient(api_key=SECRET, http_client=http)
    with pytest.raises(LlmConnectionError) as info:
        await client.complete(_plain())
    assert called == []
    assert SECRET not in str(info.value)


async def test_each_client_owns_its_http_client_by_default() -> None:
    a = AnthropicClient(api_key="k1")  # default client comes from create_safe_client
    b = AnthropicClient(api_key="k2")
    assert a._http is not b._http  # noqa: SLF001
    await a.aclose()
    await b.aclose()


async def test_large_max_tokens_streams_internally_and_returns_a_response() -> None:
    seen: list[httpx.Request] = []
    harness = AnthropicHarness()

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.stream_text(["Hel", "lo"], Usage(input_tokens=3, output_tokens=2))

    response = await harness.client(handler).complete(_plain(max_tokens=32_000))
    assert _body(seen[0])["stream"] is True
    assert _body(seen[0])["max_tokens"] == 32_000
    assert response.content == [TextPart(text="Hello")]
    assert response.usage.output_tokens == 2


async def test_max_tokens_at_streaming_threshold_is_a_plain_request() -> None:
    seen: list[httpx.Request] = []
    harness = AnthropicHarness()

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.text("ok")

    response = await harness.client(handler).complete(_plain(max_tokens=16_000))
    assert "stream" not in _body(seen[0])
    assert _body(seen[0])["max_tokens"] == 16_000
    assert response.content == [TextPart(text="ok")]


async def test_max_tokens_just_above_streaming_threshold_is_streamed() -> None:
    seen: list[httpx.Request] = []
    harness = AnthropicHarness()

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.stream_text(["ok"], Usage(input_tokens=3, output_tokens=2))

    response = await harness.client(handler).complete(_plain(max_tokens=16_001))
    assert _body(seen[0])["stream"] is True
    assert _body(seen[0])["max_tokens"] == 16_001
    assert response.content == [TextPart(text="ok")]


async def test_pdf_document_part_is_sent_as_base64_document_block() -> None:
    doc = DocumentPart(data=b"%PDF-1.4 x", name="t.pdf")
    messages = [Message(role="user", content=[TextPart(text="read"), doc])]
    sent = _body(await _capture(_plain(messages=messages)))["messages"][0]["content"]
    assert sent[1]["type"] == "document"
    assert sent[1]["source"] == {
        "type": "base64",
        "media_type": "application/pdf",
        "data": base64.b64encode(b"%PDF-1.4 x").decode(),
    }


def _image_400(message: str = "This model does not support image input.") -> httpx.Response:
    return _json(
        400, {"type": "error", "error": {"type": "invalid_request_error", "message": message}}
    )


async def test_image_part_is_sent_as_base64_image_block() -> None:
    img = ImagePart(data=IMAGE_BYTES, media_type="image/webp")
    messages = [Message(role="user", content=[TextPart(text="read"), img])]
    sent = _body(await _capture(_plain(messages=messages)))["messages"][0]["content"]
    assert sent[1] == {
        "type": "image",
        "source": {"type": "base64", "media_type": "image/webp", "data": IMAGE_B64},
    }


async def test_image_rejection_is_unsupported_input_only_on_image_requests() -> None:
    await check_image_rejection_is_unsupported_input(AnthropicHarness(), _image_400())


async def test_image_bytes_never_reach_logs_or_errors(caplog: pytest.LogCaptureFixture) -> None:
    await check_image_bytes_never_leak(AnthropicHarness(), _image_400(), caplog)


async def test_web_search_sends_only_the_search_tool_with_max_uses() -> None:
    body = _body(await _capture(_plain(web_search=True, web_search_max_uses=2)))
    assert body["tools"] == [{"type": WEB_SEARCH_TOOL, "name": "web_search", "max_uses": 2}]


async def test_web_search_without_max_uses_omits_it() -> None:
    body = _body(await _capture(_plain(web_search=True)))
    assert body["tools"] == [{"type": WEB_SEARCH_TOOL, "name": "web_search"}]


async def test_web_search_allowed_domains_are_sent_on_the_tool() -> None:
    body = _body(await _capture(_plain(web_search=True, web_search_allowed_domains=["a.example"])))
    assert body["tools"] == [
        {"type": WEB_SEARCH_TOOL, "name": "web_search", "allowed_domains": ["a.example"]}
    ]


async def test_default_request_has_no_search_tool() -> None:
    assert "tools" not in _body(await _capture(_plain()))


async def test_web_search_pause_turn_is_other_stop_reason() -> None:
    harness = AnthropicHarness()
    reply = _message([{"type": "text", "text": "partial"}], "pause_turn", None)
    response = await harness.client(lambda _r: reply).complete(_plain(web_search=True))
    assert response.stop_reason == "other"


# --- the final message of a stream -------------------------------------------------------


def _deltas(
    block: dict[str, object], deltas: list[dict[str, object]], index: int
) -> list[tuple[str, dict[str, object]]]:
    start = {"type": "content_block_start", "index": index, "content_block": block}
    stop = {"type": "content_block_stop", "index": index}
    return [
        ("content_block_start", start),
        *(
            ("content_block_delta", {"type": "content_block_delta", "index": index, "delta": d})
            for d in deltas
        ),
        ("content_block_stop", stop),
    ]


def _message_start() -> tuple[str, dict[str, object]]:
    message = {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": MODEL,
        "content": [],
        "stop_reason": None,
        "stop_sequence": None,
        "usage": {"input_tokens": 5, "output_tokens": 1},
    }
    return ("message_start", {"type": "message_start", "message": message})


def _message_end(stop: str) -> list[tuple[str, dict[str, object]]]:
    delta = {"type": "message_delta", "delta": {"stop_reason": stop}, "usage": {"output_tokens": 9}}
    return [("message_delta", delta), ("message_stop", {"type": "message_stop"})]


async def _completed(events: list[tuple[str, dict[str, object]]]) -> Completed:
    client = AnthropicHarness().client(lambda _r: _sse(events))
    last = [event async for event in client.stream(_plain())][-1]
    assert isinstance(last, Completed)
    return last


async def test_stream_joins_thinking_text_and_tool_input_deltas() -> None:
    events = [
        _message_start(),
        *_deltas(
            {"type": "thinking", "thinking": "", "signature": ""},
            [
                {"type": "thinking_delta", "thinking": "h"},
                {"type": "thinking_delta", "thinking": "mm"},
                {"type": "signature_delta", "signature": "sig"},
            ],
            0,
        ),
        *_deltas(
            {"type": "text", "text": ""},
            [{"type": "text_delta", "text": "Hel"}, {"type": "text_delta", "text": "lo"}],
            1,
        ),
        *_deltas(
            {"type": "tool_use", "id": "t1", "name": "get_day", "input": {}},
            [
                {"type": "input_json_delta", "partial_json": '{"da'},
                {"type": "input_json_delta", "partial_json": 'y": 2}'},
            ],
            2,
        ),
        *_message_end("tool_use"),
    ]
    response = (await _completed(events)).response
    assert response.text == "Hello"
    assert response.tool_calls[0].input == {"day": 2}
    assert response.stop_reason == "tool_use"
    assert response.usage.input_tokens == 5
    assert response.usage.output_tokens == 9
    assert response.content[0] == OpaquePart(
        provider="anthropic", data={"type": "thinking", "thinking": "hmm", "signature": "sig"}
    )


async def test_stream_cut_off_inside_tool_input_keeps_the_partial_input() -> None:
    events = [
        _message_start(),
        *_deltas(
            {"type": "tool_use", "id": "t1", "name": "get_day", "input": {}},
            [{"type": "input_json_delta", "partial_json": '{"day": 2, "note": "ab'}],
            0,
        ),
        *_message_end("max_tokens"),
    ]
    response = (await _completed(events)).response
    assert response.tool_calls[0].input == {"day": 2}
    assert response.stop_reason == "max_tokens"


@pytest.mark.parametrize(
    "events",
    [
        [],
        [*_deltas({"type": "text", "text": ""}, [], 0)],
        # a delta for a block that never started
        [_message_start(), _deltas({}, [{"type": "text_delta", "text": "x"}], 3)[1]],
    ],
)
async def test_stream_out_of_order_is_a_provider_error(
    events: list[tuple[str, dict[str, object]]],
) -> None:
    with pytest.raises(LlmProviderError) as caught:
        await _completed(events)
    assert caught.value.__context__ is None


class _DropsMidStream(httpx.AsyncByteStream):
    """An SSE body that starts, then the connection drops."""

    async def __aiter__(self) -> Any:
        yield (
            b'event: message_start\ndata: {"type": "message_start", "message": {"id": "m",'
            b' "type": "message", "role": "assistant", "model": "x", "content": [],'
            b' "stop_reason": null, "stop_sequence": null,'
            b' "usage": {"input_tokens": 1, "output_tokens": 1}}}\n\n'
        )
        raise httpx.ReadError("connection reset")


def _dropped(_: httpx.Request) -> httpx.Response:
    return httpx.Response(
        200, stream=_DropsMidStream(), headers={"content-type": "text/event-stream"}
    )


def _stream_error(error_type: str, message: str = "secret detail") -> httpx.Response:
    return _sse([("error", {"type": "error", "error": {"type": error_type, "message": message}})])


def _assert_clean(error: BaseException) -> None:
    assert error.__cause__ is None
    assert error.__context__ is None
    assert "secret detail" not in str(error)


async def test_stream_dropped_mid_reply_is_a_connection_error() -> None:
    client = AnthropicHarness().client(_dropped)
    with pytest.raises(LlmConnectionError) as info:
        async for _ in client.stream(_plain()):
            pass
    _assert_clean(info.value)


async def test_large_complete_dropped_mid_reply_is_a_connection_error() -> None:
    client = AnthropicHarness().client(_dropped)
    with pytest.raises(LlmConnectionError) as info:
        await client.complete(_plain(max_tokens=32_000))
    _assert_clean(info.value)


@pytest.mark.parametrize(
    ("error_type", "expected"),
    [
        ("overloaded_error", LlmProviderError),
        ("api_error", LlmProviderError),
        ("rate_limit_error", LlmRateLimitError),
        ("authentication_error", LlmAuthError),
        ("permission_error", LlmAuthError),
        ("billing_error", LlmQuotaError),
        ("invalid_request_error", LlmRequestError),
    ],
)
async def test_in_stream_error_event_maps_by_type(
    error_type: str, expected: type[LlmError]
) -> None:
    client = AnthropicHarness().client(lambda _r: _stream_error(error_type))
    with pytest.raises(expected) as info:
        async for _ in client.stream(_plain()):
            pass
    assert type(info.value) is expected
    _assert_clean(info.value)
    with pytest.raises(expected) as info2:
        await client.complete(_plain(max_tokens=32_000))
    assert type(info2.value) is expected
    _assert_clean(info2.value)
    assert "HTTP 200" not in str(info.value)
    assert "HTTP 200" not in str(info2.value)


async def test_in_stream_invalid_request_with_credit_balance_text_is_a_quota_error() -> None:
    client = AnthropicHarness().client(
        lambda _r: _stream_error("invalid_request_error", "Your credit balance is too low")
    )
    with pytest.raises(LlmQuotaError):
        async for _ in client.stream(_plain()):
            pass
    with pytest.raises(LlmQuotaError):
        await client.complete(_plain(max_tokens=32_000))


async def test_stream_dropped_after_message_start_carries_the_reported_usage() -> None:
    client = AnthropicHarness().client(_dropped)
    with pytest.raises(LlmConnectionError) as info:
        async for _ in client.stream(_plain()):
            pass
    assert info.value.usage == Usage(input_tokens=1, output_tokens=1)
    with pytest.raises(LlmConnectionError) as info2:
        await client.complete(_plain(max_tokens=32_000))
    assert info2.value.usage == Usage(input_tokens=1, output_tokens=1)


async def test_in_stream_error_after_message_delta_carries_the_latest_totals() -> None:
    events = [
        _message_start(),
        ("message_delta", {"type": "message_delta", "delta": {}, "usage": {"output_tokens": 9}}),
        ("error", {"type": "error", "error": {"type": "overloaded_error", "message": "x"}}),
    ]
    client = AnthropicHarness().client(lambda _r: _sse(events))
    with pytest.raises(LlmProviderError) as info:
        async for _ in client.stream(_plain()):
            pass
    assert info.value.usage == Usage(input_tokens=5, output_tokens=9)


async def test_failure_before_any_event_carries_no_usage() -> None:
    client = AnthropicHarness().client(lambda _r: _stream_error("overloaded_error"))
    with pytest.raises(LlmProviderError) as info:
        async for _ in client.stream(_plain()):
            pass
    assert info.value.usage is None
