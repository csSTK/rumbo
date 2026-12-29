import json
import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select

from rumbo.ai_settings.models import AiUsage
from rumbo.config import Settings
from rumbo.integrations.llm.types import LlmAuthError, LlmProviderError
from rumbo.trips.models import RouteLeg
from tests.helpers.ai import save_key
from tests.helpers.llm import reply
from tests.helpers.trips import _day, _place, _stop, _trip


async def _trip_with_two_issues(a, db_session) -> str:  # type: ignore[no-untyped-def]
    t = await _trip(a, start_date="2026-11-09", max_drive_minutes_per_day=60)
    place = await _place(db_session)
    d0 = await _day(a, t)
    await _day(a, t)
    s0 = await _stop(a, t, d0["id"], place, kind="sight")
    s1 = await _stop(a, t, d0["id"], place, kind="sight")
    db_session.add(
        RouteLeg(
            trip_id=t,
            from_stop_id=s0["id"],
            to_stop_id=s1["id"],
            mode="drive",
            distance_m=100_000,
            duration_s=7200,
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    return t


def _ok(items: list[dict]) -> object:
    return reply(json.dumps({"items": items}))


async def _plain(a, t) -> list[dict]:  # type: ignore[no-untyped-def]
    return (await a.get(f"/api/trips/{t}/feasibility")).json()


async def test_wording_is_mapped_by_index(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    plain = await _plain(a, t)
    assert len(plain) == 2
    llm.script = [
        _ok(
            [
                {"index": 1, "message": "Second one", "suggestion": "Add a stop."},
                {"index": 0, "message": "First one", "suggestion": None},
            ]
        )
    ]
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ai"] is True and body["fallback_reason"] is None
    out = body["issues"]
    assert [i["code"] for i in out] == [i["code"] for i in plain]
    assert [i["message"] for i in out] == [i["message"] for i in plain]  # plain stays
    assert out[0]["ai_message"] == "First one" and out[0]["suggestion"] is None
    assert out[1]["ai_message"] == "Second one" and out[1]["suggestion"] == "Add a stop."
    req = llm.requests[0]
    assert req.effort == "low" and req.response_schema is not None
    user = req.messages[0].content
    assert isinstance(user, str) and "<untrusted>" in user
    n = await db_session.scalar(
        select(func.count()).select_from(AiUsage).where(AiUsage.feature == "feasibility_text")
    )
    assert n == 1


async def test_wording_prompt_keeps_the_openstreetmap_source_and_uncertainty(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [_ok([{"index": 0, "message": "First one"}])]
    assert (await a.post(f"/api/trips/{t}/feasibility/explain", {})).status_code == 200
    system = " ".join(llm.requests[0].system.split())
    assert "closed, closed_all_day or closes_during_visit" in system
    assert "name OpenStreetMap as the source" in system
    assert "keep the uncertainty" in system
    assert "check with the place" in system
    assert "never tell the traveller to move or remove the stop" in system


async def test_unknown_and_duplicate_indexes_are_ignored(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [
        _ok(
            [
                {"index": 0, "message": "A", "suggestion": None},
                {"index": 0, "message": "A again", "suggestion": None},
                {"index": 1, "message": "B", "suggestion": None},
                {"index": 7, "message": "Invented issue", "suggestion": None},
                {"index": -1, "message": "Invented too", "suggestion": None},
            ]
        )
    ]
    body = (await a.post(f"/api/trips/{t}/feasibility/explain", {})).json()
    assert body["ai"] is True and len(body["issues"]) == 2
    assert [i["ai_message"] for i in body["issues"]] == ["A", "B"]
    assert "Invented" not in json.dumps(body)


async def test_uncovered_issue_keeps_plain_text(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [_ok([{"index": 1, "message": "B", "suggestion": None}])]
    body = (await a.post(f"/api/trips/{t}/feasibility/explain", {})).json()
    assert body["ai"] is True
    assert body["issues"][0]["ai_message"] is None and body["issues"][0]["message"]
    assert body["issues"][1]["ai_message"] == "B"


async def test_nothing_usable_falls_back(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [_ok([{"index": 9, "message": "x", "suggestion": None}])]
    body = (await a.post(f"/api/trips/{t}/feasibility/explain", {})).json()
    assert body["ai"] is False and body["fallback_reason"] == "error"
    assert all(i["ai_message"] is None for i in body["issues"]) and len(body["issues"]) == 2


async def test_without_key_returns_plain_warnings(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip_with_two_issues(a, db_session)
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ai"] is False and body["fallback_reason"] == "no_key"
    assert [i["message"] for i in body["issues"]] == [i["message"] for i in await _plain(a, t)]
    assert llm.requests == []


async def test_provider_errors_fall_back(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [LlmProviderError("boom")]
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200 and r.json()["ai"] is False
    assert r.json()["fallback_reason"] == "error" and len(r.json()["issues"]) == 2
    llm.script = [reply("not json"), reply("still not")]
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200 and r.json()["fallback_reason"] == "error"


async def test_invalid_key_falls_back_and_is_marked(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [LlmAuthError("401")]
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200 and r.json()["ai"] is False
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})  # key now invalid -> no call
    assert r.status_code == 200 and r.json()["fallback_reason"] == "no_key"
    assert len(llm.requests) == 1


async def test_daily_limit_falls_back(make_actor, db_session, llm, settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    from rumbo.config import get_settings

    a.app.dependency_overrides[get_settings] = lambda: Settings(
        **{**settings.model_dump(), "ai_daily_limit_feasibility_text": 0}
    )
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200, r.text
    assert r.json()["ai"] is False and r.json()["fallback_reason"] == "limit"
    assert llm.requests == []


async def test_no_issues_makes_no_call(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip(a)
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200 and r.json()["issues"] == [] and llm.requests == []


async def test_viewer_uses_own_key_and_outsider_gets_404(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    outsider = await make_actor("o@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    # the viewer has no key of their own: the owner's key is not used
    r = await viewer.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.status_code == 200 and r.json()["fallback_reason"] == "no_key"
    assert len(r.json()["issues"]) == 2 and llm.requests == []
    assert (await outsider.post(f"/api/trips/{t}/feasibility/explain", {})).status_code == 404
    assert uuid.UUID(t)


async def test_wording_with_numbers_absent_from_plain_message_is_dropped(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    plain = await _plain(a, t)
    keep = " ".join(plain[1]["message"].split())
    llm.script = [
        _ok(
            [
                {"index": 0, "message": "That is a 9 hour day.", "suggestion": None},
                {"index": 1, "message": f"Friendly: {keep}", "suggestion": "Try day 3."},
            ]
        )
    ]
    body = (await a.post(f"/api/trips/{t}/feasibility/explain", {})).json()
    assert body["ai"] is True
    assert body["issues"][0]["ai_message"] is None and body["issues"][0]["suggestion"] is None
    assert body["issues"][1]["ai_message"] == f"Friendly: {keep}"


def test_numbers_guard_unit() -> None:
    from rumbo.planner.wording import numbers_subset

    assert numbers_subset("Day 1 has 7 h of driving.", "A long day: 7 h driving on day 1")
    assert not numbers_subset("Day 1 has 7 h of driving.", "That is 9 h")
    assert numbers_subset("2,5 h", "2.5 hours")
    assert numbers_subset("no digits", "still none")
    assert not numbers_subset("no digits", "now 3")


async def test_suggestion_with_numbers_absent_from_plain_message_is_dropped(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    plain = await _plain(a, t)
    keep = " ".join(plain[1]["message"].split())
    llm.script = [
        _ok(
            [
                {"index": 0, "message": "Friendly first.", "suggestion": "Move it to 987654."},
                {"index": 1, "message": f"Friendly: {keep}", "suggestion": f"Check: {keep}"},
            ]
        )
    ]
    body = (await a.post(f"/api/trips/{t}/feasibility/explain", {})).json()
    assert body["ai"] is True
    # the message has no invented number, so only the suggestion is dropped
    assert body["issues"][0]["ai_message"] == "Friendly first."
    assert body["issues"][0]["suggestion"] is None
    # a suggestion that only states numbers from the plain message is kept
    assert body["issues"][1]["suggestion"] == f"Check: {keep}"


async def test_suggestion_naming_an_existing_trip_day_is_kept(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)  # the trip has days 1 and 2
    plain = await _plain(a, t)
    assert "2" not in [n for n in " ".join(i["message"] for i in plain).split() if n.isdigit()]
    llm.script = [
        _ok(
            [
                {"index": 0, "message": "Friendly first.", "suggestion": "Move it to day 2."},
                {"index": 1, "message": "Friendly second.", "suggestion": "Move it to day 99."},
            ]
        )
    ]
    body = (await a.post(f"/api/trips/{t}/feasibility/explain", {})).json()
    assert body["ai"] is True
    assert body["issues"][0]["suggestion"] == "Move it to day 2."
    # day 99 is not a day of this trip: only that suggestion is dropped
    assert body["issues"][1]["suggestion"] is None
    assert body["issues"][1]["ai_message"] == "Friendly second."
