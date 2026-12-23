import pytest
from pydantic import BaseModel

from rumbo.integrations.llm.base import add_citation, finalize_response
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
