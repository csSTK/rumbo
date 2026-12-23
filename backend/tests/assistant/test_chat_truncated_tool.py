"""An OpenAI-compatible reply cut off inside a tool call ends the turn as AI_OUTPUT_TRUNCATED
and the usage of that call is still recorded."""

import json

import httpx
from sqlalchemy import select

from rumbo.ai_settings.models import AiUsage
from rumbo.integrations.llm.openai_compatible import OpenAICompatibleClient
from rumbo.integrations.url_safety import create_safe_client
from tests.helpers.assistant import send_message, setup_chat


async def _public_resolver(host: str, port: int) -> list[str]:
    return ["93.184.216.34"]


def _chunk(choices, usage=None) -> str:  # type: ignore[no-untyped-def]
    body = {
        "id": "c",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "m",
        "choices": choices,
    }
    if usage:
        body["usage"] = usage
    return f"data: {json.dumps(body)}\n\n"


def _handler(request: httpx.Request) -> httpx.Response:
    call = {
        "index": 0,
        "id": "c1",
        "type": "function",
        "function": {"name": "propose_changes", "arguments": '{"summary": "Big plan", "ops": [{'},
    }
    body = (
        _chunk([{"index": 0, "delta": {"tool_calls": [call]}}])
        + _chunk([{"index": 0, "delta": {}, "finish_reason": "length"}])
        + _chunk([], {"prompt_tokens": 5000, "completion_tokens": 4096, "total_tokens": 9096})
        + "data: [DONE]\n\n"
    )
    return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})


async def test_tool_call_cut_off_at_the_token_limit_ends_truncated_with_usage(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch, llm
) -> None:
    def build(provider, **kw):  # type: ignore[no-untyped-def]
        http = create_safe_client(
            allow_private=False, resolver=_public_resolver, inner=httpx.MockTransport(_handler)
        )
        return OpenAICompatibleClient(
            api_key="k", base_url="https://llm.example.com/v1", model="m", http_client=http
        )

    a, tid, d1, d2, s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", build)

    r = await send_message(a, sid, "plan everything")

    blocks = [b for b in r.text.strip().split("\n\n") if b]
    name, data = blocks[-1].split("\n", 1)
    assert name == "event: error"
    assert json.loads(data.removeprefix("data: "))["code"] == "AI_OUTPUT_TRUNCATED"
    rows = (await db_session.scalars(select(AiUsage))).all()
    assert len(rows) == 1
    assert (rows[0].input_tokens, rows[0].output_tokens) == (5000, 4096)
