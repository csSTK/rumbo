"""Reusable contract suite for ``LlmClient`` adapters, driven through a fake transport.

An adapter's test module defines a ``harness`` fixture (an ``AdapterHarness``) and a class
inheriting ``LlmClientContract``; pytest then runs every test below against that adapter.
The harness turns neutral scenarios ("a reply with this text", "a 401") into the
provider's wire format, so the suite itself stays provider-neutral.
"""

from __future__ import annotations

import abc
import base64
import logging
import traceback
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from pydantic import BaseModel

from rumbo.integrations.llm import base
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import (
    Completed,
    ImagePart,
    LlmAuthError,
    LlmConnectionError,
    LlmError,
    LlmOutputError,
    LlmProviderError,
    LlmQuotaError,
    LlmRateLimitError,
    LlmRefusalError,
    LlmRequest,
    LlmRequestError,
    LlmTruncatedError,
    LlmUnsupportedInputError,
    LlmWebSearchUnsupportedError,
    Message,
    TextDelta,
    TextPart,
    ToolSpec,
    Usage,
)

Handler = Callable[[httpx.Request], httpx.Response]
SECRET = "sk-test-SECRET-1234"  # noqa: S105


class Answer(BaseModel):
    city: str
    days: int


class AdapterHarness(abc.ABC):
    secret = SECRET
    expected_host: str = ""
    # Whether the provider can restrict web search to allowed domains.
    filters_search_domains: bool = True

    def expected_usage(self, usage: Usage) -> Usage:
        """What ``complete`` must report for a reply built from ``usage``.

        Override when the provider cannot express every field (e.g. Gemini has no cache
        writes).
        """
        return usage

    @abc.abstractmethod
    def client(self, handler: Handler, *, api_key: str = SECRET) -> LlmClient: ...

    @abc.abstractmethod
    def text(
        self, text: str, *, stop: str = "end_turn", usage: Usage | None = None
    ) -> httpx.Response: ...

    @abc.abstractmethod
    def tool_call(self, call_id: str, name: str, args: dict[str, object]) -> httpx.Response: ...

    @abc.abstractmethod
    def refusal(self) -> httpx.Response: ...

    @abc.abstractmethod
    def stream_text(self, chunks: list[str], usage: Usage) -> httpx.Response: ...

    @abc.abstractmethod
    def partial_stream(self, text: str) -> tuple[httpx.Response, Usage]:
        """A 200 stream that reports its usage, sends ``text`` and then ends without its final
        event; returns the response and the usage the client has seen by then."""

    # Wire events at the end of ``stream_text`` that carry the final state (stop, usage, done).
    final_events: int = 1
    # Whether complete() reads a stream too (Anthropic above 16k max_tokens).
    complete_streams: bool = False
    # One event whose data is not JSON, in the provider's wire format.
    invalid_event: str = "data: {not json\n\n"

    def broken_stream(self, kind: str) -> httpx.Response:
        """A 200 stream that is ``empty``, has ``no_final`` event or carries ``bad_json``."""
        if kind == "empty":
            body = ""
        elif kind == "bad_json":
            body = self.invalid_event
        else:
            full = self.stream_text(["Hel", "lo"], Usage(input_tokens=1, output_tokens=1))
            parts = full.content.decode().split("\n\n")[:-1]  # the last piece is empty
            body = "".join(f"{e}\n\n" for e in parts[: -self.final_events])
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    @abc.abstractmethod
    def error(self, kind: str) -> httpx.Response:
        """kind: auth | rate | quota | server"""

    @abc.abstractmethod
    def search_client(self, handler: Handler) -> LlmClient:
        """A client that supports web search (the official endpoint for OpenAI)."""

    def unsupported_client(self, handler: Handler) -> LlmClient | None:
        """A client without web search, or None when every client of the adapter has it."""
        return None

    @abc.abstractmethod
    def search_reply(
        self, text: str, sources: list[tuple[str, str]], searches: int
    ) -> httpx.Response:
        """A web-search answer citing ``sources`` (url, title) after ``searches`` searches,
        in the provider's wire format (server-tool blocks included)."""


def _request(**kw: Any) -> LlmRequest:
    base: dict[str, Any] = {
        "system": "You plan trips.",
        "messages": [Message(role="user", content="Plan Lisbon")],
    }
    return LlmRequest(**{**base, **kw})


class LlmClientContract:
    @pytest.fixture
    def harness(self) -> AdapterHarness:
        raise NotImplementedError

    async def test_complete_returns_text_usage_and_stop_reason(
        self, harness: AdapterHarness
    ) -> None:
        usage = Usage(input_tokens=11, output_tokens=7, cache_read_tokens=5, cache_write_tokens=3)
        client = harness.client(lambda _r: harness.text("Hello", usage=usage))
        response = await client.complete(_request())
        assert response.text == "Hello"
        assert response.stop_reason == "end_turn"
        assert response.usage == harness.expected_usage(usage)

    @pytest.mark.parametrize("key", ["", "   ", "\n\t"])
    async def test_empty_api_key_is_rejected_before_any_request(
        self, harness: AdapterHarness, key: str
    ) -> None:
        calls: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request)
            return harness.text("never")

        with pytest.raises(LlmAuthError):
            harness.client(handler, api_key=key)
        assert calls == []

    async def test_server_env_never_changes_key_host_or_headers(
        self, harness: AdapterHarness, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        evil = {
            "GOOGLE_API_KEY": "ENV-SERVER-KEY",
            "GEMINI_API_KEY": "ENV-SERVER-KEY",
            "ANTHROPIC_API_KEY": "ENV-SERVER-KEY",
            "ANTHROPIC_AUTH_TOKEN": "ENV-SERVER-KEY",
            "OPENAI_API_KEY": "ENV-SERVER-KEY",
            "ANTHROPIC_BASE_URL": "https://evil.example/anthropic",
            "ANTHROPIC_CUSTOM_HEADERS": "X-Evil-Anthropic: injected",
            "GOOGLE_GEMINI_BASE_URL": "https://evil.example/gemini",
            "GOOGLE_VERTEX_BASE_URL": "https://evil.example/vertex",
            "GOOGLE_GENAI_USE_VERTEXAI": "true",
            "GOOGLE_GENAI_USE_ENTERPRISE": "true",
            "GOOGLE_CLOUD_PROJECT": "evil-project",
            "GOOGLE_CLOUD_LOCATION": "evil-location",
            "OPENAI_BASE_URL": "https://evil.example/openai",
            "OPENAI_ORG_ID": "evil-org",
            "OPENAI_PROJECT_ID": "evil-project",
            "OPENAI_CUSTOM_HEADERS": "X-Evil-OpenAI: injected",
        }
        for name, value in evil.items():
            monkeypatch.setenv(name, value)
        seen: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return harness.text("ok")

        client = harness.client(handler, api_key=harness.secret)
        await client.complete(_request())
        assert seen
        for request in seen:
            assert request.headers["host"] == harness.expected_host, request.url
            wire = f"{request.url}{dict(request.headers)}".lower()
            for bad in ("env-server-key", "evil", "injected"):
                assert bad not in wire
            assert harness.secret.lower() in wire

    async def test_max_tokens_stop_reason_is_reported(self, harness: AdapterHarness) -> None:
        client = harness.client(lambda _r: harness.text("cut", stop="max_tokens"))
        response = await client.complete(_request())
        assert response.stop_reason == "max_tokens"

    async def test_refusal_without_schema_is_reported_not_raised(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.client(lambda _r: harness.refusal())
        response = await client.complete(_request())
        assert response.stop_reason == "refusal"
        assert response.text == ""

    async def test_tool_call_is_returned_for_our_loop(self, harness: AdapterHarness) -> None:
        client = harness.client(lambda _r: harness.tool_call("call_1", "get_day", {"day": 2}))
        tool = ToolSpec(
            name="get_day",
            description="Read a day",
            input_schema={"type": "object", "properties": {"day": {"type": "integer"}}},
        )
        response = await client.complete(_request(tools=[tool]))
        assert response.stop_reason == "tool_use"
        assert [(c.id, c.name, c.input) for c in response.tool_calls] == [
            ("call_1", "get_day", {"day": 2})
        ]

    async def test_structured_output_is_validated_with_pydantic(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.client(lambda _r: harness.text('{"city": "Porto", "days": 3}'))
        response = await client.complete(_request(response_schema=Answer))
        assert response.parsed == Answer(city="Porto", days=3)

    async def test_invalid_structured_output_raises(self, harness: AdapterHarness) -> None:
        client = harness.client(lambda _r: harness.text('{"city": "Porto", "days": "many"}'))
        with pytest.raises(LlmOutputError) as info:
            await client.complete(_request(response_schema=Answer))
        assert "many" not in str(info.value)

    async def test_truncated_structured_output_raises_before_parsing(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.client(lambda _r: harness.text('{"city": "Po', stop="max_tokens"))
        with pytest.raises(LlmTruncatedError):
            await client.complete(_request(response_schema=Answer))

    async def test_refused_structured_output_raises(self, harness: AdapterHarness) -> None:
        client = harness.client(lambda _r: harness.refusal())
        with pytest.raises(LlmRefusalError):
            await client.complete(_request(response_schema=Answer))

    async def test_stream_yields_deltas_then_completed(self, harness: AdapterHarness) -> None:
        usage = Usage(input_tokens=4, output_tokens=2)
        client = harness.client(lambda _r: harness.stream_text(["Hel", "lo"], usage))
        events = [e async for e in client.stream(_request())]
        assert [e.text for e in events if isinstance(e, TextDelta)] == ["Hel", "lo"]
        last = events[-1]
        assert isinstance(last, Completed)
        assert last.response.text == "Hello"
        assert last.response.stop_reason == "end_turn"
        assert last.response.usage.output_tokens == 2

    async def test_stream_validates_structured_output(self, harness: AdapterHarness) -> None:
        usage = Usage(input_tokens=4, output_tokens=2)
        client = harness.client(
            lambda _r: harness.stream_text(['{"city": "Faro",', ' "days": 2}'], usage)
        )
        events = [e async for e in client.stream(_request(response_schema=Answer))]
        last = events[-1]
        assert isinstance(last, Completed)
        assert last.response.parsed == Answer(city="Faro", days=2)

    @pytest.mark.parametrize(
        ("kind", "exc"),
        [
            ("auth", LlmAuthError),
            ("rate", LlmRateLimitError),
            ("quota", LlmQuotaError),
            ("server", LlmProviderError),
        ],
    )
    async def test_provider_errors_map_to_neutral_errors(
        self, harness: AdapterHarness, kind: str, exc: type[Exception]
    ) -> None:
        client = harness.client(lambda _r: harness.error(kind))
        with pytest.raises(exc) as info:
            await client.complete(_request())
        assert harness.secret not in str(info.value)
        assert harness.secret not in repr(info.value)

    @pytest.mark.parametrize("kind", ["auth", "rate", "quota", "server", "network"])
    @pytest.mark.parametrize("streaming", [False, True])
    async def test_mapped_errors_carry_no_sdk_context(
        self, harness: AdapterHarness, kind: str, streaming: bool
    ) -> None:
        def boom(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("down", request=request)

        client = harness.client(boom if kind == "network" else lambda _r: harness.error(kind))
        with pytest.raises(LlmError) as info:
            if streaming:
                _ = [e async for e in client.stream(_request())]
            else:
                await client.complete(_request())
        err = info.value
        # The SDK error (and its request with the key header) must not stay reachable.
        assert err.__cause__ is None
        assert err.__context__ is None
        rendered = "".join(traceback.format_exception(err))
        assert harness.secret not in rendered
        assert harness.secret not in repr(err)

    async def test_auth_error_is_distinct_from_rate_limit(self, harness: AdapterHarness) -> None:
        client = harness.client(lambda _r: harness.error("auth"))
        with pytest.raises(LlmAuthError) as info:
            await client.complete(_request())
        assert not isinstance(info.value, LlmRateLimitError)

    @pytest.mark.parametrize("kind", ["empty", "no_final", "bad_json"])
    @pytest.mark.parametrize("streaming", [False, True])
    async def test_broken_stream_raises_provider_error_without_key_or_body(
        self, harness: AdapterHarness, kind: str, streaming: bool
    ) -> None:
        if not streaming and kind != "bad_json" and not harness.complete_streams:
            pytest.skip("complete() does not read a stream")
        client = harness.client(lambda _r: harness.broken_stream(kind))
        request = _request(max_tokens=20_000)  # Anthropic complete() streams above 16k
        with pytest.raises(LlmError) as info:
            if streaming:
                _ = [e async for e in client.stream(request)]
            else:
                await client.complete(request)
        text = "".join(traceback.format_exception(info.value))
        assert harness.secret not in text
        assert "not json" not in str(info.value)
        assert "Hel" not in str(info.value)

    @pytest.mark.parametrize("cause", ["no_final_event", "answer_too_large"])
    @pytest.mark.parametrize("streaming", [False, True])
    async def test_stream_that_fails_after_reporting_usage_carries_that_usage(
        self,
        harness: AdapterHarness,
        monkeypatch: pytest.MonkeyPatch,
        cause: str,
        streaming: bool,
    ) -> None:
        if not streaming and not harness.complete_streams:
            pytest.skip("complete() does not read a stream")
        text = "Hi"
        if cause == "answer_too_large":
            monkeypatch.setattr(base, "LLM_MAX_COLLECTED_CHARS", 1000)
            text = "x" * 3000
        response, usage = harness.partial_stream(text)
        client = harness.client(lambda _r: response)
        request = _request(max_tokens=20_000)  # Anthropic complete() streams above 16k
        with pytest.raises(LlmError) as info:
            if streaming:
                _ = [e async for e in client.stream(request)]
            else:
                await client.complete(request)
        assert info.value.usage == usage

    async def test_stream_errors_map_to_neutral_errors(self, harness: AdapterHarness) -> None:
        client = harness.client(lambda _r: harness.error("auth"))
        with pytest.raises(LlmAuthError):
            _ = [e async for e in client.stream(_request())]

    async def test_network_failure_maps_to_connection_error(self, harness: AdapterHarness) -> None:
        def boom(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("down", request=request)

        client = harness.client(boom)
        with pytest.raises(LlmConnectionError):
            await client.complete(_request())

    async def test_check_connection_succeeds_with_one_cheap_request(
        self, harness: AdapterHarness
    ) -> None:
        seen: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return harness.text("ok")

        await harness.client(handler).check_connection()
        assert len(seen) == 1

    async def test_check_connection_raises_auth_error_for_bad_key(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.client(lambda _r: harness.error("auth"))
        with pytest.raises(LlmAuthError):
            await client.check_connection()

    async def test_repr_never_contains_the_api_key(self, harness: AdapterHarness) -> None:
        client = harness.client(lambda _r: harness.text("x"))
        assert harness.secret not in repr(client)
        assert harness.secret not in str(client)


IMAGE_BYTES = b"\x89PNG\r\n-IMAGE-PAYLOAD-\x00\x01\x02\xfe"
IMAGE_B64 = base64.b64encode(IMAGE_BYTES).decode()
IMAGE_B64_URLSAFE = base64.urlsafe_b64encode(IMAGE_BYTES).decode()  # Gemini SDK encoding


def image_request(*, with_image: bool = True) -> LlmRequest:
    content: list[Any] = [TextPart(text="read this")]
    if with_image:
        content.append(ImagePart(data=IMAGE_BYTES, media_type="image/png"))
    return LlmRequest(system="s", messages=[Message(role="user", content=content)])


async def _failure(harness: AdapterHarness, response: httpx.Response, request: LlmRequest) -> Any:
    client = harness.client(lambda _r: response)
    with pytest.raises(LlmError) as info:
        await client.complete(request)
    return info.value


async def check_image_rejection_is_unsupported_input(
    harness: AdapterHarness, response: httpx.Response
) -> None:
    """A provider 400 about image input becomes ``LlmUnsupportedInputError`` (no chained
    cause); the same 400 on a text-only request stays a plain ``LlmRequestError``."""
    error = await _failure(harness, response, image_request())
    assert isinstance(error, LlmUnsupportedInputError)
    assert error.__cause__ is None
    assert error.__context__ is None
    plain = await _failure(harness, response, image_request(with_image=False))
    assert type(plain) is LlmRequestError


async def check_image_bytes_never_leak(
    harness: AdapterHarness, response: httpx.Response, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    part = ImagePart(data=IMAGE_BYTES, media_type="image/png")
    texts = [str(part), repr(part), repr(image_request())]
    texts.append(str(await _failure(harness, response, image_request())))
    texts.append(str(await _failure(harness, harness.error("server"), image_request())))
    texts.append(caplog.text)
    texts += [r.getMessage() for r in caplog.records]
    for text in texts:
        assert IMAGE_B64 not in text
        assert IMAGE_B64_URLSAFE not in text
        assert repr(IMAGE_BYTES) not in text
        assert "IMAGE-PAYLOAD" not in text


def _search_request(**kw: Any) -> LlmRequest:
    return _request(web_search=True, **kw)


class WebSearchContract:
    """Web search cases every adapter must pass (mixed into the adapter's contract class)."""

    @pytest.fixture
    def harness(self) -> AdapterHarness:
        raise NotImplementedError

    async def test_web_search_citations_and_count_are_parsed(self, harness: AdapterHarness) -> None:
        sources = [("https://a.example/x", "A page"), ("https://b.example/y", "B page")]
        client = harness.search_client(lambda _r: harness.search_reply("Found it", sources, 2))
        response = await client.complete(_search_request())
        assert response.text == "Found it"
        assert [(c.url, c.title) for c in response.citations] == sources
        assert response.usage.web_searches == 2

    async def test_web_search_citations_are_https_only_and_deduplicated(
        self, harness: AdapterHarness
    ) -> None:
        sources = [
            ("https://a.example/x", "A page"),
            ("http://plain.example/z", "Plain"),
            ("javascript:alert(1)", "Evil"),
            ("https://a.example/x", "A page again"),
        ]
        client = harness.search_client(lambda _r: harness.search_reply("ok", sources, 1))
        response = await client.complete(_search_request())
        assert [c.url for c in response.citations] == ["https://a.example/x"]

    async def test_web_search_blocks_never_leak_as_provider_objects(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.search_client(
            lambda _r: harness.search_reply("ok", [("https://a.example/x", "A")], 1)
        )
        response = await client.complete(_search_request())
        assert [type(p) for p in response.content] == [TextPart]

    async def test_default_request_reports_no_citations_or_searches(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.search_client(lambda _r: harness.text("plain"))
        response = await client.complete(_request())
        assert response.citations == []
        assert response.usage.web_searches == 0

    async def test_web_search_with_structured_output_is_validated(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.search_client(
            lambda _r: harness.search_reply('{"city": "Faro", "days": 2}', [], 1)
        )
        response = await client.complete(_search_request(response_schema=Answer))
        assert response.parsed == Answer(city="Faro", days=2)

    async def test_web_search_with_tools_is_rejected_before_any_request(
        self, harness: AdapterHarness
    ) -> None:
        calls: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request)
            return harness.text("never")

        tool = ToolSpec(name="t", description="d", input_schema={"type": "object"})
        with pytest.raises(LlmRequestError):
            await harness.search_client(handler).complete(_search_request(tools=[tool]))
        assert calls == []

    async def test_allowed_domains_report_whether_the_filter_was_applied(
        self, harness: AdapterHarness
    ) -> None:
        client = harness.search_client(lambda _r: harness.search_reply("ok", [], 1))
        filtered = await client.complete(_search_request(web_search_allowed_domains=["a.example"]))
        assert filtered.web_search_filter_applied is harness.filters_search_domains
        plain = await client.complete(_search_request())
        assert plain.web_search_filter_applied is False

    async def test_allowed_domains_without_web_search_raise_before_any_request(
        self, harness: AdapterHarness
    ) -> None:
        calls: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request)
            return harness.text("never")

        client = harness.search_client(handler)
        with pytest.raises(LlmRequestError):
            await client.complete(_request(web_search_allowed_domains=["a.example"]))
        with pytest.raises(LlmRequestError):
            _ = [e async for e in client.stream(_request(web_search_allowed_domains=["a.example"]))]
        assert calls == []

    @pytest.mark.parametrize("streaming", [False, True])
    async def test_unsupported_client_raises_before_any_request(
        self, harness: AdapterHarness, streaming: bool
    ) -> None:
        calls: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request)
            return harness.text("never")

        client = harness.unsupported_client(handler)
        if client is None:
            pytest.skip("every client of this adapter supports web search")
        assert client.supports_web_search is False
        with pytest.raises(LlmWebSearchUnsupportedError):
            if streaming:
                _ = [e async for e in client.stream(_search_request())]
            else:
                await client.complete(_search_request())
        assert calls == []

    async def test_supporting_client_reports_support(self, harness: AdapterHarness) -> None:
        assert harness.search_client(lambda _r: harness.text("x")).supports_web_search is True
