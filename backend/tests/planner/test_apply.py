"""Applying a reflow proposal: what a kept stop keeps."""

from rumbo.planner.router import draft_ai
from tests.helpers.ai import KEY
from tests.helpers.llm import reply
from tests.helpers.trips import _day, _days, _place, _stop, _trip
from tests.planner.test_reflow import _reflow, reflow_json, rs


async def _kept_stop_with_90_minutes(make_actor, db_session):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    t = await _trip(a, vehicle_profile="car")
    day = await _day(a, t, title="Messy")
    await _stop(a, t, day["id"], await _place(db_session, "Old one"), duration_minutes=90)
    return a, t, day


async def _applied_duration(a, t, day, run) -> int | None:  # type: ignore[no-untyped-def]
    r = await a.post(f"/api/trips/{t}/planner-runs/{run.id}/apply", {})
    assert r.status_code == 200, r.text
    stops = next(d for d in await _days(a, t) if d["id"] == day["id"])["stops"]
    assert len(stops) == 1
    return stops[0]["duration_minutes"]


async def test_apply_keeps_the_duration_of_a_kept_stop_when_the_model_omits_it(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, day = await _kept_stop_with_90_minutes(make_actor, db_session)
    stop = {**rs("Old one", keep=0), "duration_minutes": None}
    run = await _reflow(a, db_session, llm, t, day, [reply(reflow_json([stop]))])
    assert await _applied_duration(a, t, day, run) == 90


async def test_apply_sets_an_explicit_new_duration_on_a_kept_stop(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t, day = await _kept_stop_with_90_minutes(make_actor, db_session)
    stop = {**rs("Old one", keep=0), "duration_minutes": 30}
    run = await _reflow(a, db_session, llm, t, day, [reply(reflow_json([stop]))])
    assert await _applied_duration(a, t, day, run) == 30
