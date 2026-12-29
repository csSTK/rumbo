"""OpenAI-compatible adapter: the shared contract suite plus request-shape checks."""

from __future__ import annotations

import base64
import json
from typing import Any

import httpx
import pytest

from rumbo.integrations.llm.openai_compatible import OpenAICompatibleClient
from rumbo.integrations.llm.types import (
    Completed,
    DocumentPart,
    ImagePart,
    LlmConnectionError,
    LlmOutputError,
    LlmProviderError,
    LlmQuotaError,
    LlmRateLimitError,
    LlmRequest,
    LlmRequestError,
    LlmTruncatedError,
    Message,
    OpaquePart,
    TextDelta,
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
BASE_URL = "https://llm.example.com/v1"
OFFICIAL_URL = "https://api.openai.com/v1"
MODEL = "gpt-test"
_FINISH = {"end_turn": "stop", "max_tokens": "length"}


async def _public_resolver(host: str, port: int) -> list[str]:
    return [PUBLIC_IP]


def _json(status: int, body: dict[str, object]) -> httpx.Response:
    # retry-after-ms keeps the SDK's single retry instant in tests
    return httpx.Response(status, json=body, headers={"retry-after-ms": "1"})


def _usage(usage: Usage | None) -> dict[str, Any]:
    u = usage or Usage(input_tokens=1, output_tokens=1)
    return {
        "prompt_tokens": u.input_tokens + u.cache_read_tokens + u.cache_write_tokens,
        "completion_tokens": u.output_tokens,
        "total_tokens": 0,
        "prompt_tokens_details": {
            "cached_tokens": u.cache_read_tokens,
            "cache_write_tokens": u.cache_write_tokens,
        },
    }


def _completion(message: dict[str, Any], finish: str, usage: Usage | None) -> httpx.Response:
    return _json(
        200,
        {
            "id": "cmpl_1",
            "object": "chat.completion",
            "created": 0,
            "model": MODEL,
            "choices": [
                {"index": 0, "message": {"role": "assistant", **message}, "finish_reason": finish}
            ],
            "usage": _usage(usage),
        },
    )


def _chunk(choices: list[dict[str, Any]], usage: dict[str, Any] | None = None) -> str:
    body: dict[str, Any] = {
        "id": "cmpl_1",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": MODEL,
        "choices": choices,
    }
    if usage:
        body["usage"] = usage
    return f"data: {json.dumps(body)}\n\n"


def _sse(chunks: list[str]) -> httpx.Response:
    body = "".join(chunks) + "data: [DONE]\n\n"
    return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})


class OpenAIHarness(AdapterHarness):
    expected_host = "llm.example.com"
    final_events = 3  # finish chunk, usage chunk, [DONE]

    def client(self, handler: Handler, *, api_key: str = SECRET) -> OpenAICompatibleClient:
        return self._build(handler, BASE_URL, api_key=api_key)

    def _build(
        self, handler: Handler, base_url: str, *, api_key: str = SECRET
    ) -> OpenAICompatibleClient:
        http = create_safe_client(
            allow_private=False, resolver=_public_resolver, inner=httpx.MockTransport(handler)
        )
        return OpenAICompatibleClient(
            api_key=api_key, base_url=base_url, model=MODEL, http_client=http
        )

    def text(
        self, text: str, *, stop: str = "end_turn", usage: Usage | None = None
    ) -> httpx.Response:
        return _completion({"content": text}, _FINISH[stop], usage)

    def tool_call(self, call_id: str, name: str, args: dict[str, object]) -> httpx.Response:
        call = {
            "id": call_id,
            "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)},
        }
        return _completion({"content": None, "tool_calls": [call]}, "tool_calls", None)

    def refusal(self) -> httpx.Response:
        return _completion({"content": None}, "content_filter", None)

    def partial_stream(self, text: str) -> tuple[httpx.Response, Usage]:
        usage = {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}
        chunk = _chunk([{"index": 0, "delta": {"content": text}}], usage)
        return _sse([chunk]), Usage(input_tokens=4, output_tokens=2)

    def stream_text(self, chunks: list[str], usage: Usage) -> httpx.Response:
        events = [
            _chunk([{"index": 0, "delta": {"role": "assistant", "content": c}}]) for c in chunks
        ]
        events.append(_chunk([{"index": 0, "delta": {}, "finish_reason": "stop"}]))
        events.append(_chunk([], _usage(usage)))
        return _sse(events)

    def error(self, kind: str) -> httpx.Response:
        match kind:
            case "auth":
                status, code, msg = 401, "invalid_api_key", "Incorrect API key provided"
            case "rate":
                status, code, msg = 429, "rate_limit_exceeded", "slow down"
            case "quota":
                status, code, msg = 429, "insufficient_quota", "You exceeded your current quota"
            case _:
                status, code, msg = 500, "server_error", "boom"
        return _json(status, {"error": {"message": msg, "type": "x", "code": code}})

    def search_client(self, handler: Handler) -> OpenAICompatibleClient:
        return self._build(handler, OFFICIAL_URL)

    def unsupported_client(self, handler: Handler) -> OpenAICompatibleClient:
        return self.client(handler)

    def search_reply(
        self, text: str, sources: list[tuple[str, str]], searches: int
    ) -> httpx.Response:
        output: list[dict[str, Any]] = [
            {
                "type": "web_search_call",
                "id": f"ws_{n}",
                "status": "completed",
                "action": {"type": "search", "query": "q"},
            }
            for n in range(searches)
        ]
        output.append(
            {
                "type": "message",
                "id": "msg_1",
                "role": "assistant",
                "status": "completed",
                "content": [
                    {
                        "type": "output_text",
                        "text": text,
                        "annotations": [
                            {
                                "type": "url_citation",
                                "url": url,
                                "title": title,
                                "start_index": 0,
                                "end_index": 1,
                            }
                            for url, title in sources
                        ],
                    }
                ],
            }
        )
        return _json(200, _responses_body(output))


def _responses_body(output: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    return {
        "id": "resp_1",
        "object": "response",
        "created_at": 0,
        "model": MODEL,
        "status": "completed",
        "output": output,
        "parallel_tool_calls": True,
        "tool_choice": "auto",
        "tools": [],
        "usage": {
            "input_tokens": 10,
            "input_tokens_details": {"cached_tokens": 4},
            "output_tokens": 5,
            "output_tokens_details": {"reasoning_tokens": 0},
            "total_tokens": 15,
        },
        **extra,
    }


class TestOpenAICompatibleContract(LlmClientContract, WebSearchContract):
    @pytest.fixture
    def harness(self) -> AdapterHarness:
        return OpenAIHarness()


def _body(request: httpx.Request) -> Any:
    return json.loads(request.content)


async def _capture(request: LlmRequest) -> httpx.Request:
    seen: list[httpx.Request] = []
    harness = OpenAIHarness()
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


async def test_uses_user_base_url_model_and_chat_completions_path() -> None:
    request = await _capture(_plain(max_tokens=99))
    assert request.url.path == "/v1/chat/completions"
    body = _body(request)
    assert body["model"] == MODEL
    assert body["max_completion_tokens"] == 99
    assert body["messages"] == [
        {"role": "system", "content": "Static system prompt."},
        {"role": "user", "content": "Trip data and request"},
    ]


async def test_requests_are_ip_pinned_through_the_safe_client() -> None:
    request = await _capture(_plain())
    assert request.url.host == PUBLIC_IP
    assert request.headers["host"] == "llm.example.com"
    assert request.headers["authorization"] == f"Bearer {SECRET}"


async def test_effort_is_not_sent() -> None:
    assert "reasoning_effort" not in _body(await _capture(_plain(effort="high")))


async def test_structured_output_sends_strict_json_schema() -> None:
    fmt = _body(await _capture(_plain(response_schema=Answer)))["response_format"]
    assert fmt["type"] == "json_schema"
    assert fmt["json_schema"]["strict"] is True
    schema = fmt["json_schema"]["schema"]
    assert set(schema["properties"]) == {"city", "days"}
    assert schema["additionalProperties"] is False


async def test_tools_are_sent_as_function_tools() -> None:
    tool = ToolSpec(name="t", description="d", input_schema={"type": "object", "properties": {}})
    body = _body(await _capture(_plain(tools=[tool])))
    assert body["tools"] == [
        {
            "type": "function",
            "function": {
                "name": "t",
                "description": "d",
                "parameters": {"type": "object", "properties": {}},
            },
        }
    ]


async def test_tool_loop_messages_map_to_assistant_tool_calls_and_tool_role() -> None:
    messages = [
        Message(role="user", content="go"),
        Message(
            role="assistant",
            content=[
                OpaquePart(provider="anthropic", data={"type": "thinking"}),
                TextPart(text="calling"),
                ToolUsePart(id="c1", name="t", input={"a": 1}),
            ],
        ),
        Message(
            role="user",
            content=[
                ToolResultPart(tool_use_id="c1", content="42"),
                TextPart(text="thanks"),
            ],
        ),
    ]
    sent = _body(await _capture(_plain(messages=messages)))["messages"]
    assert sent[2] == {
        "role": "assistant",
        "content": "calling",
        "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "t", "arguments": '{"a": 1}'}}
        ],
    }
    assert sent[3] == {"role": "tool", "tool_call_id": "c1", "content": "42"}
    assert sent[4] == {"role": "user", "content": "thanks"}


async def test_tool_error_result_is_marked() -> None:
    messages = [
        Message(role="user", content="go"),
        Message(role="assistant", content=[ToolUsePart(id="c1", name="t", input={})]),
        Message(
            role="user", content=[ToolResultPart(tool_use_id="c1", content="bad", is_error=True)]
        ),
    ]
    sent = _body(await _capture(_plain(messages=messages)))["messages"]
    assert sent[-1]["content"] == "Error: bad"


async def test_usage_input_tokens_exclude_cache_reads_and_writes() -> None:
    harness = OpenAIHarness()
    usage = Usage(input_tokens=10, output_tokens=2, cache_read_tokens=30, cache_write_tokens=4)
    response = await harness.client(lambda _r: harness.text("x", usage=usage)).complete(_plain())
    assert response.usage == usage


async def test_missing_usage_is_zero() -> None:
    reply = _json(
        200,
        {
            "id": "c",
            "object": "chat.completion",
            "created": 0,
            "model": MODEL,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "x"},
                    "finish_reason": "stop",
                }
            ],
        },
    )
    response = await OpenAIHarness().client(lambda _r: reply).complete(_plain())
    assert response.usage == Usage()


async def test_message_refusal_field_is_a_refusal() -> None:
    harness = OpenAIHarness()
    reply = _completion({"content": None, "refusal": "I can't help"}, "stop", None)
    response = await harness.client(lambda _r: reply).complete(_plain())
    assert response.stop_reason == "refusal"


async def test_invalid_tool_arguments_raise_without_echoing_them() -> None:
    harness = OpenAIHarness()
    call = {"id": "c1", "type": "function", "function": {"name": "t", "arguments": "{secret-oops"}}
    reply = _completion({"content": None, "tool_calls": [call]}, "tool_calls", None)
    with pytest.raises(LlmOutputError) as info:
        await harness.client(lambda _r: reply).complete(_plain())
    assert "secret-oops" not in str(info.value)


async def test_streamed_tool_call_is_assembled() -> None:
    def delta(**tc: Any) -> str:
        return _chunk([{"index": 0, "delta": {"tool_calls": [{"index": 0, **tc}]}}])

    events = [
        delta(id="c1", type="function", function={"name": "t", "arguments": '{"a":'}),
        delta(function={"arguments": " 1}"}),
        _chunk([{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]),
    ]
    client = OpenAIHarness().client(lambda _r: _sse(events))
    last = [e async for e in client.stream(_plain())][-1]
    assert last.response.stop_reason == "tool_use"  # type: ignore[union-attr]
    assert [(c.id, c.name, c.input) for c in last.response.tool_calls] == [("c1", "t", {"a": 1})]  # type: ignore[union-attr]


async def test_tool_calls_with_stop_finish_reason_are_tool_use() -> None:
    # Ollama and OpenRouter report finish_reason "stop" alongside tool_calls.
    call = {"id": "c1", "type": "function", "function": {"name": "t", "arguments": "{}"}}
    reply = _completion({"content": "", "tool_calls": [call]}, "stop", None)
    response = await OpenAIHarness().client(lambda _r: reply).complete(_plain())
    assert response.stop_reason == "tool_use"
    assert [c.name for c in response.tool_calls] == ["t"]


async def test_streamed_tool_calls_with_stop_finish_reason_are_tool_use() -> None:
    def delta(**tc: Any) -> str:
        return _chunk([{"index": 0, "delta": {"tool_calls": [{"index": 0, **tc}]}}])

    events = [
        delta(id="c1", type="function", function={"name": "t", "arguments": "{}"}),
        _chunk([{"index": 0, "delta": {}, "finish_reason": "stop"}]),
    ]
    client = OpenAIHarness().client(lambda _r: _sse(events))
    last = [e async for e in client.stream(_plain())][-1]
    assert last.response.stop_reason == "tool_use"  # type: ignore[union-attr]
    assert [c.name for c in last.response.tool_calls] == ["t"]  # type: ignore[union-attr]


async def test_tool_calls_cut_off_at_length_are_max_tokens() -> None:
    # Truncation wins over tool calls, as in the Anthropic adapter (stop_reason max_tokens).
    call = {"id": "c1", "type": "function", "function": {"name": "t", "arguments": "{}"}}
    reply = _completion({"content": None, "tool_calls": [call]}, "length", None)
    response = await OpenAIHarness().client(lambda _r: reply).complete(_plain())
    assert response.stop_reason == "max_tokens"


async def test_streamed_tool_calls_cut_off_at_length_are_max_tokens() -> None:
    def delta(**tc: Any) -> str:
        return _chunk([{"index": 0, "delta": {"tool_calls": [{"index": 0, **tc}]}}])

    events = [
        delta(id="c1", type="function", function={"name": "t", "arguments": "{}"}),
        _chunk([{"index": 0, "delta": {}, "finish_reason": "length"}]),
    ]
    client = OpenAIHarness().client(lambda _r: _sse(events))
    last = [e async for e in client.stream(_plain())][-1]
    assert last.response.stop_reason == "max_tokens"  # type: ignore[union-attr]


async def test_tool_calls_without_finish_reason_are_tool_use() -> None:
    call = {"id": "c1", "type": "function", "function": {"name": "t", "arguments": "{}"}}
    message = {"role": "assistant", "content": None, "tool_calls": [call]}
    body = {
        "id": "c",
        "object": "chat.completion",
        "created": 0,
        "model": MODEL,
        "choices": [{"index": 0, "message": message, "finish_reason": None}],
    }
    response = await OpenAIHarness().client(lambda _r: _json(200, body)).complete(_plain())
    assert response.stop_reason == "tool_use"


async def test_credit_and_rate_errors_are_distinct() -> None:
    harness = OpenAIHarness()
    with pytest.raises(LlmQuotaError):
        await harness.client(lambda _r: harness.error("quota")).complete(_plain())
    with pytest.raises(LlmRateLimitError) as info:
        await harness.client(lambda _r: harness.error("rate")).complete(_plain())
    assert not isinstance(info.value, LlmQuotaError)


async def test_forbidden_maps_to_auth_error() -> None:
    from rumbo.integrations.llm.types import LlmAuthError

    reply = _json(403, {"error": {"message": "nope", "type": "x", "code": None}})
    with pytest.raises(LlmAuthError):
        await OpenAIHarness().client(lambda _r: reply).complete(_plain())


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
    client = OpenAICompatibleClient(
        api_key=SECRET, base_url=BASE_URL, model=MODEL, http_client=http
    )
    with pytest.raises(LlmConnectionError) as info:
        await client.complete(_plain())
    assert called == []
    assert SECRET not in str(info.value)
    with pytest.raises(LlmConnectionError):
        async for _ in client.stream(_plain()):
            pass
    assert called == []


async def test_each_client_owns_its_http_client_by_default() -> None:
    a = OpenAICompatibleClient(api_key="k1", base_url=BASE_URL, model=MODEL)
    b = OpenAICompatibleClient(api_key="k2", base_url=BASE_URL, model=MODEL)
    assert a._http is not b._http  # noqa: SLF001
    await a.aclose()
    await b.aclose()


async def test_pdf_document_part_is_sent_as_file_content_part() -> None:
    doc = DocumentPart(data=b"%PDF-1.4 x", name="t.pdf")
    messages = [Message(role="user", content=[TextPart(text="read"), doc])]
    sent = _body(await _capture(_plain(messages=messages)))["messages"]
    user = [m for m in sent if m["role"] == "user"][0]["content"]
    assert user[0] == {"type": "text", "text": "read"}
    assert user[1]["type"] == "file"
    assert user[1]["file"]["filename"] == "t.pdf"
    expected = "data:application/pdf;base64," + base64.b64encode(b"%PDF-1.4 x").decode()
    assert user[1]["file"]["file_data"] == expected


def _image_400(message: str = "This model does not support image input.") -> httpx.Response:
    return _json(
        400, {"error": {"message": message, "type": "invalid_request_error", "code": None}}
    )


async def test_image_part_is_sent_as_image_url_with_data_url() -> None:
    img = ImagePart(data=IMAGE_BYTES, media_type="image/jpeg")
    messages = [Message(role="user", content=[TextPart(text="read"), img])]
    sent = _body(await _capture(_plain(messages=messages)))["messages"]
    user = [m for m in sent if m["role"] == "user"][0]["content"]
    assert user[0] == {"type": "text", "text": "read"}
    assert user[1] == {
        "type": "image_url",
        "image_url": {"url": f"data:image/jpeg;base64,{IMAGE_B64}"},
    }


async def test_image_rejection_is_unsupported_input_only_on_image_requests() -> None:
    await check_image_rejection_is_unsupported_input(OpenAIHarness(), _image_400())


async def test_image_bytes_never_reach_logs_or_errors(caplog: pytest.LogCaptureFixture) -> None:
    await check_image_bytes_never_leak(OpenAIHarness(), _image_400(), caplog)


async def _capture_search(request: LlmRequest) -> httpx.Request:
    seen: list[httpx.Request] = []
    harness = OpenAIHarness()

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.search_reply('{"city": "Faro", "days": 1}', [], 1)

    await harness.search_client(handler).complete(request)
    return seen[0]


async def test_web_search_uses_the_responses_api_with_the_search_tool_only() -> None:
    request = await _capture_search(_plain(web_search=True, web_search_max_uses=2, max_tokens=99))
    assert request.url.path == "/v1/responses"
    body = _body(request)
    assert body["tools"] == [{"type": "web_search"}]
    assert body["max_tool_calls"] == 2
    assert body["max_output_tokens"] == 99
    assert body["instructions"] == "Static system prompt."
    assert body["input"] == [{"role": "user", "content": "Trip data and request"}]
    assert "text" not in body


@pytest.mark.parametrize(
    "part",
    [
        ImagePart(data=IMAGE_BYTES, media_type="image/jpeg"),
        DocumentPart(data=b"%PDF-1.4 x", name="t.pdf"),
    ],
)
async def test_web_search_rejects_image_and_document_parts_before_any_request(part: Any) -> None:
    seen: list[httpx.Request] = []
    harness = OpenAIHarness()

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.search_reply("{}", [], 1)

    messages = [Message(role="user", content=[TextPart(text="read"), part])]
    with pytest.raises(LlmRequestError):
        await harness.search_client(handler).complete(_plain(web_search=True, messages=messages))
    assert seen == []


async def test_web_search_allowed_domains_are_sent_as_a_filter() -> None:
    request = await _capture_search(
        _plain(web_search=True, web_search_allowed_domains=["a.example", "b.example"])
    )
    assert _body(request)["tools"] == [
        {"type": "web_search", "filters": {"allowed_domains": ["a.example", "b.example"]}}
    ]


async def test_web_search_structured_output_sends_strict_schema() -> None:
    body = _body(await _capture_search(_plain(web_search=True, response_schema=Answer)))
    fmt = body["text"]["format"]
    assert (fmt["type"], fmt["name"], fmt["strict"]) == ("json_schema", "Answer", True)


async def test_default_request_on_official_endpoint_has_no_search_tool() -> None:
    seen: list[httpx.Request] = []
    harness = OpenAIHarness()

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return harness.text("ok")

    await harness.search_client(handler).complete(_plain())
    assert seen[0].url.path == "/v1/chat/completions"
    assert "tools" not in _body(seen[0])


@pytest.mark.parametrize(
    ("url", "supported"),
    [
        ("https://api.openai.com/v1", True),
        ("https://API.OPENAI.COM/v1/", True),
        ("https://openrouter.ai/api/v1", False),
        ("https://api.openai.com.evil.example/v1", False),
        ("https://evil.example/api.openai.com/v1", False),
        ("https://api.openai.com@evil.example/v1", False),
        ("https://api.openai.com:8443/v1", True),
    ],
)
async def test_only_the_official_endpoint_supports_web_search(url: str, supported: bool) -> None:
    client = OpenAIHarness()._build(lambda _r: httpx.Response(500), url)
    assert client.supports_web_search is supported


async def test_streamed_web_search_yields_text_then_completed() -> None:
    harness = OpenAIHarness()
    client = harness.search_client(
        lambda _r: harness.search_reply("Found", [("https://a.example/x", "A")], 1)
    )
    events = [e async for e in client.stream(_plain(web_search=True))]
    assert [e.text for e in events if isinstance(e, TextDelta)] == ["Found"]
    done = events[-1]
    assert isinstance(done, Completed)
    assert [c.url for c in done.response.citations] == ["https://a.example/x"]
    assert done.response.usage == Usage(
        input_tokens=6, output_tokens=5, cache_read_tokens=4, web_searches=1
    )


async def test_web_search_truncation_is_max_tokens() -> None:
    harness = OpenAIHarness()
    body = _responses_body(
        [], status="incomplete", incomplete_details={"reason": "max_output_tokens"}
    )
    client = harness.search_client(lambda _r: _json(200, body))
    response = await client.complete(_plain(web_search=True))
    assert response.stop_reason == "max_tokens"


def _cut_tool_stream(finish: str) -> list[str]:
    partial = {"tool_calls": [{"index": 0, "id": "c1", "type": "function"}]}
    partial["tool_calls"][0]["function"] = {"name": "t", "arguments": '{"a": [1, 2'}  # type: ignore[index]
    return [
        _chunk([{"index": 0, "delta": partial}]),
        _chunk([{"index": 0, "delta": {}, "finish_reason": finish}]),
        _chunk([], {"prompt_tokens": 5000, "completion_tokens": 4096, "total_tokens": 9096}),
    ]


async def test_streamed_tool_arguments_cut_off_at_length_raise_truncated_with_usage() -> None:
    client = OpenAIHarness().client(lambda _r: _sse(_cut_tool_stream("length")))
    with pytest.raises(LlmTruncatedError) as info:
        [e async for e in client.stream(_plain())]
    assert info.value.usage == Usage(input_tokens=5000, output_tokens=4096)
    assert '"a"' not in str(info.value)


async def test_streamed_invalid_tool_arguments_keep_output_error_with_usage() -> None:
    client = OpenAIHarness().client(lambda _r: _sse(_cut_tool_stream("tool_calls")))
    with pytest.raises(LlmOutputError) as info:
        [e async for e in client.stream(_plain())]
    assert not isinstance(info.value, LlmTruncatedError)
    assert info.value.usage == Usage(input_tokens=5000, output_tokens=4096)


async def test_completion_tool_arguments_cut_off_at_length_raise_truncated_with_usage() -> None:
    call = {"id": "c1", "type": "function", "function": {"name": "t", "arguments": '{"a": [1'}}
    usage = Usage(input_tokens=5000, output_tokens=4096)
    reply = _completion({"content": None, "tool_calls": [call]}, "length", usage)
    with pytest.raises(LlmTruncatedError) as info:
        await OpenAIHarness().client(lambda _r: reply).complete(_plain())
    assert info.value.usage == usage


async def test_completion_invalid_tool_arguments_keep_output_error_with_usage() -> None:
    call = {"id": "c1", "type": "function", "function": {"name": "t", "arguments": "{oops"}}
    usage = Usage(input_tokens=7, output_tokens=3)
    reply = _completion({"content": None, "tool_calls": [call]}, "tool_calls", usage)
    with pytest.raises(LlmOutputError) as info:
        await OpenAIHarness().client(lambda _r: reply).complete(_plain())
    assert not isinstance(info.value, LlmTruncatedError)
    assert info.value.usage == usage


async def test_stream_cut_off_after_the_usage_chunk_carries_that_usage() -> None:
    chunks = [
        _chunk([{"index": 0, "delta": {"content": "Hi"}}]),
        _chunk([], {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}),
    ]
    client = OpenAIHarness().client(lambda _r: _sse(chunks))
    with pytest.raises(LlmProviderError) as info:
        [e async for e in client.stream(_plain())]
    assert info.value.usage == Usage(input_tokens=7, output_tokens=3)


async def test_stream_cut_off_without_a_usage_chunk_carries_none() -> None:
    chunks = [_chunk([{"index": 0, "delta": {"content": "Hi"}}])]
    client = OpenAIHarness().client(lambda _r: _sse(chunks))
    with pytest.raises(LlmProviderError) as info:
        [e async for e in client.stream(_plain())]
    assert info.value.usage is None


class _MalformedUsageThenDrop(httpx.AsyncByteStream):
    """A stream whose usage chunk holds a string count, then the connection drops."""

    async def __aiter__(self) -> Any:
        yield _chunk([], {"prompt_tokens": "many", "completion_tokens": 3}).encode()
        raise httpx.ReadError("connection reset")


async def test_malformed_usage_before_a_dropped_stream_stays_a_connection_error() -> None:
    def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, stream=_MalformedUsageThenDrop(), headers={"content-type": "text/event-stream"}
        )

    client = OpenAIHarness().client(handler)
    with pytest.raises(LlmConnectionError) as info:
        [e async for e in client.stream(_plain())]
    assert info.value.usage is None
    assert info.value.__cause__ is None
    assert info.value.__context__ is None
    assert SECRET not in str(info.value)
    assert "many" not in str(info.value)


async def test_malformed_usage_before_a_cut_off_stream_stays_a_provider_error() -> None:
    chunks = [_chunk([], {"prompt_tokens": "many", "completion_tokens": 3})]
    client = OpenAIHarness().client(lambda _r: _sse(chunks))
    with pytest.raises(LlmProviderError) as info:
        [e async for e in client.stream(_plain())]
    assert info.value.usage is None
    assert info.value.__cause__ is None
    assert info.value.__context__ is None
    assert "many" not in str(info.value)
