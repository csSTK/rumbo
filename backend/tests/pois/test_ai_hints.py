import json

import pytest
from sqlalchemy import func, select

from rumbo.ai_settings.models import AiUsage
from rumbo.config import Settings, get_settings
from rumbo.integrations.llm.types import LlmAuthError, LlmProviderError
from rumbo.pois.ai_hints import allowed_url
from tests.assistant.conftest import _fresh_cipher
from tests.helpers.llm import reply
from tests.helpers.pois import _place, _setup, _stop

__all__ = ["_fresh_cipher"]

KEY = "sk-ant-api03-SECRETSECRETSECRETSECRETSECRETSECRET-a1b2"
HW = "https://www.hostelworld.com/search?search_keywords=Lagos"


async def _save_key(a) -> None:  # type: ignore[no-untyped-def]
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text


async def _day(alice, db_session):  # type: ignore[no-untyped-def]
    trip_id, d0, d1 = await _setup(alice, db_session)
    p = await _place(db_session, "Lagos", -8.6, 37.1)
    await _stop(db_session, d0, 0, p)
    await db_session.flush()
    return f"/api/trips/{trip_id}/days/{d0.id}/hints/ai"


def _ok(hints: list[dict]) -> object:
    return reply(json.dumps({"hints": hints}))


async def test_valid_output_is_mapped(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    await _save_key(alice)
    url = await _day(alice, db_session)
    llm.script = [
        _ok(
            [
                {"text": "Dorms in Lagos start around 20 EUR.", "kind": "accommodation", "url": HW},
                {"text": "Take the bus to Faro.", "kind": "transport", "url": None},
            ]
        )
    ]
    r = await alice.post(url, {})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ai"] is True and body["fallback_reason"] is None
    assert [h["text"] for h in body["hints"]] == [
        "Dorms in Lagos start around 20 EUR.",
        "Take the bus to Faro.",
    ]
    assert body["hints"][0]["kind"] == "accommodation" and body["hints"][0]["url"] == HW
    assert body["hints"][1]["url"] is None
    req = llm.requests[0]
    assert req.response_schema is not None
    user = req.messages[0].content
    assert isinstance(user, str) and "<untrusted>" in user and "Lagos" in user
    n = await db_session.scalar(
        select(func.count()).select_from(AiUsage).where(AiUsage.feature == "hints")
    )
    assert n == 1


async def test_links_outside_allowlist_are_dropped(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    await _save_key(alice)
    url = await _day(alice, db_session)
    llm.script = [
        _ok(
            [
                {"text": "Evil", "kind": "accommodation", "url": "https://evil.example/x"},
                {"text": "Plain http", "kind": "transport", "url": "http://www.rome2rio.com/a"},
                {
                    "text": "Lookalike",
                    "kind": "transport",
                    "url": "https://www.rome2rio.com.evil.io/",
                },
                {
                    "text": "Userinfo",
                    "kind": "transport",
                    "url": "https://www.rome2rio.com@evil.io/",
                },
                {"text": "Fine", "kind": "transport", "url": "https://www.rome2rio.com/map/A/B"},
                {"text": "See https://evil.example now", "kind": "general", "url": None},
            ]
        )
    ]
    body = (await alice.post(url, {})).json()
    assert body["ai"] is True
    by_text = {h["text"]: h["url"] for h in body["hints"]}
    assert by_text == {
        "Evil": None,
        "Plain http": None,
        "Lookalike": None,
        "Userinfo": None,
        "Fine": "https://www.rome2rio.com/map/A/B",
    }


async def test_invalid_output_is_retried_once(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    await _save_key(alice)
    url = await _day(alice, db_session)
    llm.script = [reply("not json"), _ok([{"text": "Ok", "kind": "general", "url": None}])]
    body = (await alice.post(url, {})).json()
    assert body["ai"] is True and body["hints"][0]["text"] == "Ok"
    assert len(llm.requests) == 2
    llm.script = [reply("nope"), reply("still nope")]
    body = (await alice.post(url, {})).json()
    assert body["ai"] is False and body["fallback_reason"] == "error" and body["hints"] == []


async def test_without_key_falls_back(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    url = await _day(alice, db_session)
    r = await alice.post(url, {})
    assert r.status_code == 200, r.text
    assert r.json() == {"ai": False, "fallback_reason": "no_key", "hints": []}
    assert llm.requests == []


async def test_limit_falls_back(alice, db_session, llm, settings) -> None:  # type: ignore[no-untyped-def]
    await _save_key(alice)
    url = await _day(alice, db_session)
    alice.app.dependency_overrides[get_settings] = lambda: Settings(
        **{**settings.model_dump(), "ai_daily_limit_hints": 0}
    )
    r = await alice.post(url, {})
    assert r.status_code == 200, r.text
    assert r.json()["ai"] is False and r.json()["fallback_reason"] == "limit"
    assert llm.requests == []


async def test_provider_errors_fall_back(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    await _save_key(alice)
    url = await _day(alice, db_session)
    llm.script = [LlmProviderError("boom")]
    r = await alice.post(url, {})
    assert r.status_code == 200 and r.json()["fallback_reason"] == "error"
    llm.script = [LlmAuthError("401")]
    r = await alice.post(url, {})
    assert r.status_code == 200 and r.json()["ai"] is False


async def test_empty_day_makes_no_call(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    await _save_key(alice)
    trip_id, d0, _ = await _setup(alice, db_session)
    r = await alice.post(f"/api/trips/{trip_id}/days/{d0.id}/hints/ai", {})
    assert r.status_code == 200 and r.json()["hints"] == [] and llm.requests == []


async def test_foreign_day_is_404(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    import uuid

    await _save_key(alice)
    trip_id, _, _ = await _setup(alice, db_session)
    r = await alice.post(f"/api/trips/{trip_id}/days/{uuid.uuid4()}/hints/ai", {})
    assert r.status_code == 404


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("https://www.rome2rio.com/map/A/B", "https://www.rome2rio.com/map/A/B"),
        ("  https://www.rome2rio.com/map/A/B \n", "https://www.rome2rio.com/map/A/B"),
        ("HTTPS://WWW.ROME2RIO.COM/Map", "https://www.rome2rio.com/Map"),
        (
            "https://WWW.Hostelworld.com/s?q=caf%C3%A9%20x",
            "https://www.hostelworld.com/s?q=caf%C3%A9%20x",
        ),
        ("https://shop.flixbus.com/search#top", "https://shop.flixbus.com/search#top"),
        ("https://www.hostelworld.com", "https://www.hostelworld.com"),
    ],
)
def test_allowed_url_rebuilds_normalised_url(raw: str, expected: str) -> None:
    assert allowed_url(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        None,
        "",
        "   ",
        "http://www.rome2rio.com/",
        "HTTP://www.rome2rio.com/",
        "javascript:alert(1)",
        "//www.rome2rio.com/",
        "www.rome2rio.com/map",
        "https:/www.rome2rio.com/",
        "https://user:pw@www.rome2rio.com/",
        "https://user@www.rome2rio.com/",
        "https://www.rome2rio.com@evil.io/",
        "https://evil.io\\@www.rome2rio.com/",
        "https://www.rome2rio.com:443/",
        "https://www.rome2rio.com.evil.io/",
        "https://evil.io/www.rome2rio.com",
        "https://www.rome2rio.com./",
        "https://xn--rome2rio-com-1.example/",
        "https://\u0445ttps.example/",
        "https://\uff57\uff57\uff57.rome2rio.com/",
        "https://www.rome2rio.com%2eevil.io/",
        "https://%77ww.rome2rio.com/",
    ],
)
def test_allowed_url_rejects_unsafe_or_foreign_urls(raw: str | None) -> None:
    assert allowed_url(raw) is None


@pytest.mark.parametrize(
    "raw",
    [
        "https://www.rome2rio.com/a\tb\nc",
        "\r\nhttps://shop.flixbus.com/\t",
    ],
)
def test_allowed_url_output_has_no_whitespace_or_control_chars(raw: str) -> None:
    out = allowed_url(raw)
    assert out is not None
    assert all(not (ch.isspace() or ord(ch) < 32) for ch in out)
    assert out.startswith("https://")


async def test_hints_prompt_german_for_de_user(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.pois.ai_hints import SYSTEM_PROMPT

    await _save_key(alice)
    assert (await alice.patch("/api/me", {"locale": "de"})).status_code == 200
    url = await _day(alice, db_session)
    llm.script = [_ok([])]
    await alice.post(url, {})
    system = llm.requests[0].system
    assert system.startswith(SYSTEM_PROMPT) and "German" in system[len(SYSTEM_PROMPT) :]


async def test_hints_prompt_unchanged_for_en_user(alice, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.pois.ai_hints import SYSTEM_PROMPT

    await _save_key(alice)
    url = await _day(alice, db_session)
    llm.script = [_ok([])]
    await alice.post(url, {})
    assert llm.requests[0].system == SYSTEM_PROMPT


@pytest.mark.parametrize(("locale", "name"), [("es", "Spanish"), ("fr", "French")])
async def test_hints_prompt_names_language_for_es_fr_user(
    alice, db_session, llm, locale, name
) -> None:  # type: ignore[no-untyped-def]
    from rumbo.pois.ai_hints import SYSTEM_PROMPT

    await _save_key(alice)
    assert (await alice.patch("/api/me", {"locale": locale})).status_code == 200
    url = await _day(alice, db_session)
    llm.script = [_ok([])]
    await alice.post(url, {})
    system = llm.requests[0].system
    assert system.startswith(SYSTEM_PROMPT) and name in system[len(SYSTEM_PROMPT) :]
