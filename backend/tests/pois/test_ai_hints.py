import json

from sqlalchemy import func, select

from rumbo.ai_settings.models import AiUsage
from rumbo.config import Settings, get_settings
from rumbo.integrations.llm.types import LlmAuthError, LlmProviderError
from tests.assistant.conftest import reply
from tests.planner.conftest import DraftClient, _fresh_cipher, llm
from tests.pois.test_hints_api import _place, _setup, _stop, alice, source

__all__ = ["DraftClient", "_fresh_cipher", "llm", "alice", "source"]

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
