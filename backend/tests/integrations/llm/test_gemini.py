"""Gemini adapter: the shared contract suite plus request-shape checks."""

from __future__ import annotations

import base64
import json
from typing import Any

import httpx
import pytest

from rumbo.integrations.llm.gemini import GeminiClient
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
    IMAGE_B64_URLSAFE,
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
MODEL = "gemini-test"
_FINISH = {"end_turn": "STOP", "max_tokens": "MAX_TOKENS"}


async def _public_resolver(host: str, port: int) -> list[str]:
    return [PUBLIC_IP]


def _json(status: int, body: dict[str, Any]) -> httpx.Response:
    return httpx.Response(status, json=body)


def _usage(usage: Usage | None) -> dict[str, int]:
    u = usage or Usage(input_tokens=1, output_tokens=1)
    return {
        "promptTokenCount": u.input_tokens + u.cache_read_tokens,
        "cachedContentTokenCount": u.cache_read_tokens,
        "candidatesTokenCount": u.output_tokens,
        "totalTokenCount": 0,
    }


def _body_of(
    parts: list[dict[str, Any]], finish: str | None, usage: Usage | None
) -> dict[str, Any]:
    candidate: dict[str, Any] = {"index": 0}
    if parts:
        candidate["content"] = {"role": "model", "parts": parts}
    if finish:
        candidate["finishReason"] = finish
    return {"candidates": [candidate], "usageMetadata": _usage(usage), "modelVersion": MODEL}


def _reply(parts: list[dict[str, Any]], finish: str, usage: Usage | None = None) -> httpx.Response:
    return _json(200, _body_of(parts, finish, usage))


def _sse(bodies: list[dict[str, Any]]) -> httpx.Response:
    content = "".join(f"data: {json.dumps(b)}\r\n\r\n" for b in bodies)
    return httpx.Response(200, content=content, headers={"content-type": "text/event-stream"})


class GeminiHarness(AdapterHarness):
    expected_host = "generativelanguage.googleapis.com"
    filters_search_domains = False
    final_events = 1

    def expected_usage(self, usage: Usage) -> Usage:
        return usage.model_copy(update={"cache_write_tokens": 0})  # Gemini reports no writes

    def client(self, handler: Handler, *, api_key: str = SECRET) -> GeminiClient:
        http = create_safe_client(
            allow_private=False, resolver=_public_resolver, inner=httpx.MockTransport(handler)
        )
        return GeminiClient(api_key=api_key, model=MODEL, http_client=http)

    def text(
        self, text: str, *, stop: str = "end_turn", usage: Usage | None = None
    ) -> httpx.Response:
        return _reply([{"text": text}], _FINISH[stop], usage)

    def tool_call(self, call_id: str, name: str, args: dict[str, object]) -> httpx.Response:
        part = {"functionCall": {"id": call_id, "name": name, "args": args}}
        return _reply([part], "STOP")

    def refusal(self) -> httpx.Response:
        return _reply([], "SAFETY")

    def partial_stream(self, text: str) -> tuple[httpx.Response, Usage]:
        usage = Usage(input_tokens=4, output_tokens=2)
        return _sse([_body_of([{"text": text}], None, usage)]), usage

    def stream_text(self, chunks: list[str], usage: Usage) -> httpx.Response:
        bodies = [_body_of([{"text": c}], None, None) for c in chunks]
        bodies.append(_body_of([], "STOP", usage))
        return _sse(bodies)

    def error(self, kind: str) -> httpx.Response:
        match kind:
            case "auth":
                body = {"code": 403, "message": "API key invalid", "status": "PERMISSION_DENIED"}
            case "rate":
                body = {"code": 429, "message": "Too many requests", "status": "RESOURCE_EXHAUSTED"}
            case "quota":
                msg = "You exceeded your current quota, please check your plan and billing details."
                body = {"code": 429, "message": msg, "status": "RESOURCE_EXHAUSTED"}
            case _:
                body = {"code": 500, "message": "boom", "status": "INTERNAL"}
        return _json(body["code"], {"error": body})  # type: ignore[arg-type]

    def search_client(self, handler: Handler) -> GeminiClient:
        return self.client(handler)

    def search_reply(
        self, text: str, sources: list[tuple[str, str]], searches: int
    ) -> httpx.Response:
        body = _body_of([{"text": text}], "STOP", None)
        body["candidates"][0]["groundingMetadata"] = {
            "webSearchQueries": [f"query {n}" for n in range(searches)],
            "groundingChunks": [{"web": {"uri": url, "title": title}} for url, title in sources],
        }
        return _json(200, body)


class TestGeminiContract(LlmClientContract, WebSearchContract):
    @pytest.fixture
    def harness(self) -> AdapterHarness:
        return GeminiHarness()


def _body(request: httpx.Request) -> Any:
    return json.loads(request.content)


async def _capture(request: LlmRequest) -> httpx.Request:
    seen: list[httpx.Request] = []
    harness = GeminiHarness()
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


async def test_uses_model_in_path_and_sends_system_and_limits() -> None:
    request = await _capture(_plain(max_tokens=99))
    assert f"models/{MODEL}:generateContent" in request.url.path
    body = _body(request)
    assert body["systemInstruction"]["parts"] == [{"text": "Static system prompt."}]
    assert body["generationConfig"]["maxOutputTokens"] == 99
    assert body["contents"] == [{"role": "user", "parts": [{"text": "Trip data and request"}]}]


async def test_requests_are_ip_pinned_through_the_safe_client() -> None:
    request = await _capture(_plain())
    assert request.url.host == PUBLIC_IP
    assert request.headers["host"] == "generativelanguage.googleapis.com"
    assert request.headers["x-goog-api-key"] == SECRET


async def test_structured_output_sends_json_schema() -> None:
    config = _body(await _capture(_plain(response_schema=Answer)))["generationConfig"]
    assert config["responseMimeType"] == "application/json"
    assert set(config["responseJsonSchema"]["properties"]) == {"city", "days"}


async def test_tools_are_sent_as_function_declarations() -> None:
    tool = ToolSpec(name="t", description="d", input_schema={"type": "object", "properties": {}})
    body = _body(await _capture(_plain(tools=[tool])))
    assert body["tools"] == [
        {
            "functionDeclarations": [
                {
                    "name": "t",
                    "description": "d",
                    "parameters_json_schema": {"type": "object", "properties": {}},
                }
            ]
        }
    ]


async def test_tool_loop_messages_map_to_function_call_and_response() -> None:
    signature = base64.b64encode(b"sig").decode()
    messages = [
        Message(role="user", content="go"),
        Message(
            role="assistant",
            content=[
                OpaquePart(provider="anthropic", data={"type": "thinking"}),
                TextPart(text="calling"),
                ToolUsePart(id="c1", name="t", input={"a": 1}),
                OpaquePart(
                    provider="gemini", data={"tool_use_id": "c1", "thought_signature": signature}
                ),
            ],
        ),
        Message(role="user", content=[ToolResultPart(tool_use_id="c1", content="42")]),
    ]
    sent = _body(await _capture(_plain(messages=messages)))["contents"]
    assert sent[1]["role"] == "model"
    assert sent[1]["parts"][0] == {"text": "calling"}
    call = sent[1]["parts"][1]
    assert call["functionCall"] == {"id": "c1", "name": "t", "args": {"a": 1}}
    assert call["thoughtSignature"] == signature
    assert sent[2]["parts"][0]["functionResponse"] == {
        "id": "c1",
        "name": "t",
        "response": {"output": "42"},
    }


async def test_function_call_without_id_gets_one_and_signature_is_kept() -> None:
    harness = GeminiHarness()
    part = {
        "functionCall": {"name": "t", "args": {"a": 1}},
        "thoughtSignature": base64.b64encode(b"sig").decode(),
    }
    response = await harness.client(lambda _r: _reply([part], "STOP")).complete(_plain())
    assert response.stop_reason == "tool_use"
    assert response.tool_calls[0].id.startswith("call_")
    opaque = response.content[1]
    assert isinstance(opaque, OpaquePart)
    assert opaque.data["tool_use_id"] == response.tool_calls[0].id


async def test_thought_parts_are_dropped() -> None:
    harness = GeminiHarness()
    parts: list[dict[str, Any]] = [{"text": "thinking...", "thought": True}, {"text": "answer"}]
    response = await harness.client(lambda _r: _reply(parts, "STOP")).complete(_plain())
    assert response.text == "answer"


async def test_usage_excludes_cache_and_counts_thinking_as_output() -> None:
    harness = GeminiHarness()
    body = _body_of([{"text": "x"}], "STOP", None)
    body["usageMetadata"] = {
        "promptTokenCount": 40,
        "cachedContentTokenCount": 30,
        "candidatesTokenCount": 5,
        "thoughtsTokenCount": 7,
    }
    response = await harness.client(lambda _r: _json(200, body)).complete(_plain())
    assert response.usage == Usage(input_tokens=10, output_tokens=12, cache_read_tokens=30)


@pytest.mark.parametrize("reason", ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"])
async def test_safety_finish_reasons_are_refusals(reason: str) -> None:
    harness = GeminiHarness()
    response = await harness.client(lambda _r: _reply([], reason)).complete(_plain())
    assert response.stop_reason == "refusal"


async def test_blocked_prompt_is_a_refusal() -> None:
    body = {"promptFeedback": {"blockReason": "SAFETY"}, "usageMetadata": _usage(None)}
    response = await GeminiHarness().client(lambda _r: _json(200, body)).complete(_plain())
    assert response.stop_reason == "refusal"


async def test_invalid_key_reported_as_400_is_an_auth_error() -> None:
    body = {"error": {"code": 400, "message": "API key not valid.", "status": "INVALID_ARGUMENT"}}
    with pytest.raises(LlmAuthError):
        await GeminiHarness().client(lambda _r: _json(400, body)).complete(_plain())


async def test_credit_and_rate_errors_are_distinct() -> None:
    harness = GeminiHarness()
    with pytest.raises(LlmQuotaError):
        await harness.client(lambda _r: harness.error("quota")).complete(_plain())
    with pytest.raises(LlmRateLimitError) as info:
        await harness.client(lambda _r: harness.error("rate")).complete(_plain())
    assert not isinstance(info.value, LlmQuotaError)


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
    client = GeminiClient(api_key=SECRET, model=MODEL, http_client=http)
    with pytest.raises(LlmConnectionError) as info:
        await client.complete(_plain())
    assert called == []
    assert SECRET not in str(info.value)


async def test_each_client_owns_its_http_client_by_default() -> None:
    a = GeminiClient(api_key="k1", model=MODEL)
    b = GeminiClient(api_key="k2", model=MODEL)
    assert a._http is not b._http  # noqa: SLF001
    await a.aclose()
    await b.aclose()


async def test_aclose_closes_the_sdk_sync_client_and_the_async_client() -> None:
    client = GeminiClient(api_key="k", model=MODEL)
    sync_http = client._sdk._api_client._httpx_client  # noqa: SLF001
    assert sync_http is not None
    assert not sync_http.is_closed
    await client.aclose()
    assert sync_http.is_closed
    assert client._http.is_closed  # noqa: SLF001


async def test_pdf_document_part_is_sent_as_inline_data() -> None:
    doc = DocumentPart(data=b"%PDF-1.4 x", name="t.pdf")
    messages = [Message(role="user", content=[TextPart(text="read"), doc])]
    sent = _body(await _capture(_plain(messages=messages)))["contents"][0]["parts"]
    # google-genai 3 writes the Blob fields in snake_case (the API accepts both spellings)
    assert sent[1]["inlineData"] == {
        "mime_type": "application/pdf",
        "data": base64.b64encode(b"%PDF-1.4 x").decode(),
    }


def _image_400(message: str = "Image input is not supported by this model.") -> httpx.Response:
    return _json(400, {"error": {"code": 400, "message": message, "status": "INVALID_ARGUMENT"}})


async def test_image_part_is_sent_as_inline_data() -> None:
    img = ImagePart(data=IMAGE_BYTES, media_type="image/png")
    messages = [Message(role="user", content=[TextPart(text="read"), img])]
    sent = _body(await _capture(_plain(messages=messages)))["contents"][0]["parts"]
    assert sent[1]["inlineData"] == {"mime_type": "image/png", "data": IMAGE_B64_URLSAFE}


async def test_image_rejection_is_unsupported_input_only_on_image_requests() -> None:
    await check_image_rejection_is_unsupported_input(GeminiHarness(), _image_400())


async def test_image_bytes_never_reach_logs_or_errors(caplog: pytest.LogCaptureFixture) -> None:
    await check_image_bytes_never_leak(GeminiHarness(), _image_400(), caplog)


async def test_web_search_sends_the_google_search_tool_only() -> None:
    body = _body(await _capture(_plain(web_search=True, web_search_max_uses=2)))
    assert body["tools"] == [{"googleSearch": {}}]


async def test_web_search_allowed_domains_are_not_sent() -> None:
    body = _body(await _capture(_plain(web_search=True, web_search_allowed_domains=["a.example"])))
    assert body["tools"] == [{"googleSearch": {}}]


async def test_default_request_has_no_search_tool() -> None:
    assert "tools" not in _body(await _capture(_plain()))


async def test_streamed_web_search_collects_citations_from_chunks() -> None:
    harness = GeminiHarness()
    first = _body_of([{"text": "Hel"}], None, None)
    last = _body_of([{"text": "lo"}], "STOP", Usage(input_tokens=1, output_tokens=1))
    last["candidates"][0]["groundingMetadata"] = {
        "webSearchQueries": ["a", "b"],
        "groundingChunks": [{"web": {"uri": "https://a.example/x", "title": "A"}}],
    }
    client = harness.client(lambda _r: _sse([first, last]))
    events = [e async for e in client.stream(_plain(web_search=True))]
    done = events[-1]
    assert isinstance(done, Completed)
    assert [(c.url, c.title) for c in done.response.citations] == [("https://a.example/x", "A")]
    assert done.response.usage.web_searches == 2


async def test_two_function_calls_without_ids_get_distinct_ids() -> None:
    harness = GeminiHarness()
    part = {"functionCall": {"name": "t", "args": {}}}
    client = harness.client(lambda _r: _reply([part], "STOP"))
    first = (await client.complete(_plain())).tool_calls[0].id
    second = (await client.complete(_plain())).tool_calls[0].id
    assert first != second


async def test_two_step_loop_without_ids_pairs_each_response_with_its_own_call() -> None:
    harness = GeminiHarness()
    seen: list[httpx.Request] = []
    steps = iter(["get_trip", "get_day"])

    def handler(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return _reply([{"functionCall": {"name": next(steps), "args": {}}}], "STOP")

    client = harness.client(handler)
    messages = [Message(role="user", content="go")]
    for result in ("TRIP", "DAY"):
        call = (await client.complete(_plain(messages=messages))).tool_calls[0]
        messages += [
            Message(role="assistant", content=[call]),
            Message(role="user", content=[ToolResultPart(tool_use_id=call.id, content=result)]),
        ]
    sent = _body(await _capture(_plain(messages=messages)))["contents"]
    responses = [
        p["functionResponse"]["name"] for c in sent for p in c["parts"] if "functionResponse" in p
    ]
    assert responses == ["get_trip", "get_day"]


def _searching_chunk(usage: dict[str, Any] | None = None) -> dict[str, Any]:
    chunk = _body_of([{"text": "Hi"}], None, Usage(input_tokens=4, output_tokens=2))
    queries = ["rome hotels", "rome hotels", "rome hostels", "rome camping"]
    chunk["candidates"][0]["groundingMetadata"] = {"webSearchQueries": queries}
    if usage is not None:
        chunk["usageMetadata"] = usage
    return chunk


async def test_stream_cut_off_after_a_usage_chunk_carries_that_usage() -> None:
    client = GeminiHarness().client(lambda _r: _sse([_searching_chunk()]))
    with pytest.raises(LlmProviderError) as info:
        [e async for e in client.stream(_plain(web_search=True))]
    # three distinct queries, the duplicate counts once
    assert info.value.usage == Usage(input_tokens=4, output_tokens=2, web_searches=3)


async def test_failed_stream_counts_at_most_the_search_budget() -> None:
    client = GeminiHarness().client(lambda _r: _sse([_searching_chunk()]))
    with pytest.raises(LlmProviderError) as info:
        [e async for e in client.stream(_plain(web_search=True, web_search_max_uses=2))]
    assert info.value.usage is not None
    assert info.value.usage.web_searches == 2


async def test_malformed_usage_before_a_broken_stream_stays_an_llm_error() -> None:
    bad = {"promptTokenCount": "many", "candidatesTokenCount": {"x": 1}}
    client = GeminiHarness().client(lambda _r: _sse([_searching_chunk(bad)]))
    with pytest.raises(LlmError) as info:
        [e async for e in client.stream(_plain())]
    assert info.value.__cause__ is None
    assert info.value.__context__ is None
    assert SECRET not in str(info.value)
    assert "many" not in str(info.value)


async def test_stream_failing_before_any_chunk_carries_no_usage() -> None:
    client = GeminiHarness().client(lambda _r: _sse([]))
    with pytest.raises(LlmProviderError) as info:
        [e async for e in client.stream(_plain())]
    assert info.value.usage is None
