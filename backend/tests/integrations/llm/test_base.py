import pytest

from rumbo.integrations.llm.base import add_citation
from rumbo.integrations.llm.types import Citation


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
