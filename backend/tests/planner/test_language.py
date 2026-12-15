"""The user's locale reaches the AI prompts as trusted reply-language text (de: German, en:
unchanged). Covers draft, reflow and wording; hints and chat have their own test files."""

import pytest

from rumbo.planner.prompts import REFLOW_SYSTEM_PROMPT, SYSTEM_PROMPT
from rumbo.planner.wording import numbers_subset
from tests.helpers.ai import save_key
from tests.helpers.llm import reply
from tests.helpers.planner import FakeGeocoder, FakeRouter
from tests.planner import test_reflow as rf
from tests.planner.test_draft import _run, draft_json
from tests.planner.test_wording import _ok, _trip_with_two_issues


async def _set_locale(a, locale: str) -> None:  # type: ignore[no-untyped-def]
    r = await a.patch("/api/me", {"locale": locale})
    assert r.status_code == 200, r.text


async def test_draft_prompt_german_for_de_user(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, job, rid = await _start_with(make_actor, db_session, llm, "de")
    llm.script = [reply(draft_json())]
    await _run(db_session, job, FakeGeocoder(), FakeRouter(), rid)
    system = llm.requests[0].system
    assert system.startswith(SYSTEM_PROMPT) and "German" in system[len(SYSTEM_PROMPT) :]


async def test_draft_prompt_unchanged_for_en_user(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, job, rid = await _start_with(make_actor, db_session, llm, "en")
    llm.script = [reply(draft_json())]
    await _run(db_session, job, FakeGeocoder(), FakeRouter(), rid)
    assert llm.requests[0].system == SYSTEM_PROMPT


async def _start_with(make_actor, db, llm, locale):  # type: ignore[no-untyped-def]
    """Like test_draft._start, with the user's locale set before the run is created."""
    import uuid

    from rumbo.planner.router import draft_ai
    from tests.helpers.ai import KEY

    a = await make_actor(f"{locale}@example.com")
    a.app.dependency_overrides.pop(draft_ai)
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    await _set_locale(a, locale)
    t = (await a.post("/api/trips", {"title": "P", "travel_style": "road_trip"})).json()["id"]
    r = await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "go"})
    assert r.status_code == 201, r.text
    return a, a.jobs[0], uuid.UUID(r.json()["id"])


async def test_reflow_prompt_german_for_de_user(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, day, _ = await rf._setup(make_actor, db_session)
    await _set_locale(a, "de")
    await rf._reflow(
        a, db_session, llm, t, day, [reply(rf.reflow_json([rf.rs("Old two", keep=1)]))]
    )
    system = llm.requests[0].system
    assert (
        system.startswith(REFLOW_SYSTEM_PROMPT) and "German" in system[len(REFLOW_SYSTEM_PROMPT) :]
    )


async def test_reflow_prompt_unchanged_for_en_user(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t, day, _ = await rf._setup(make_actor, db_session)
    await rf._reflow(
        a, db_session, llm, t, day, [reply(rf.reflow_json([rf.rs("Old two", keep=1)]))]
    )
    assert llm.requests[0].system == REFLOW_SYSTEM_PROMPT


async def test_wording_prompt_german_for_de_user(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.planner import wording

    a = await make_actor("a@example.com")
    await save_key(a)
    await _set_locale(a, "de")
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [_ok([])]
    await a.post(f"/api/trips/{t}/feasibility/explain", {})
    system = llm.requests[0].system
    assert (
        system.startswith(wording.SYSTEM_PROMPT)
        and "German" in system[len(wording.SYSTEM_PROMPT) :]
    )


async def test_wording_prompt_unchanged_for_en_user(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from rumbo.planner import wording

    a = await make_actor("a@example.com")
    await save_key(a)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [_ok([])]
    await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert llm.requests[0].system == wording.SYSTEM_PROMPT


def test_numbers_guard_accepts_german_formats() -> None:
    # decimal comma, thousands point, thousands space, German time
    assert numbers_subset("Day 1 has 2.5 h of driving.", "Tag 1 hat 2,5 Std. Fahrt.")
    assert numbers_subset("Budget 1200 EUR", "Das Budget von 1.200 EUR")
    assert numbers_subset("Budget 1200 EUR", "Das Budget von 1 200 EUR")
    assert numbers_subset("Budget 1,200 EUR", "Budget: 1.200 EUR")
    assert numbers_subset("Arrives 14:30", "Ankunft um 14:30 Uhr")
    # invented numbers are still dropped in German wording
    assert not numbers_subset("Day 1 has 2.5 h of driving.", "Tag 1 hat 3,5 Std. Fahrt.")
    assert not numbers_subset("Budget 1200 EUR", "Das Budget von 1.300 EUR")
    assert not numbers_subset("Budget 12 EUR", "Das Budget von 1.200 EUR")


def test_numbers_guard_accepts_german_dates_and_times() -> None:
    plain = "Arrival on 2026-11-14 at 14:30 is after closing."
    assert numbers_subset(plain, "Die Ankunft am 14.11.2026 um 14.30 Uhr ist nach Ladenschluss.")
    assert numbers_subset(plain, "Ankunft am 14.11.2026 um 14:30 Uhr")
    assert numbers_subset("Arrival on 2026-11-04", "Ankunft am 4.11.2026")
    assert numbers_subset("Arrival on 2026-11-04 at 09:05", "Ankunft am 04.11.2026 um 9.05 Uhr")
    # an invented date or time is still dropped
    assert not numbers_subset(plain, "Die Ankunft am 15.11.2026 um 14.30 Uhr")
    assert not numbers_subset(plain, "Die Ankunft am 14.12.2026 um 14.30 Uhr")
    assert not numbers_subset(plain, "Die Ankunft am 14.11.2027 um 14.30 Uhr")
    assert not numbers_subset(plain, "Die Ankunft am 14.11.2026 um 15.30 Uhr")
    assert not numbers_subset(plain, "Die Ankunft am 14.11.2026 um 14.45 Uhr")
    # parts that occur in the plain text do not make an invented whole date or time pass
    assert not numbers_subset(plain, "Die Ankunft am 30.11.2026")
    assert not numbers_subset(plain, "Die Ankunft um 11.30 Uhr")
    assert not numbers_subset(plain, "Die Ankunft um 14.11 Uhr")
    assert not numbers_subset(plain, "Die Ankunft um 11:14 Uhr")
    # English wording that repeats the ISO date and time still passes
    assert numbers_subset(plain, "You arrive on 2026-11-14 at 14:30, after closing.")


async def test_german_wording_with_invented_number_is_dropped(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await save_key(a)
    await _set_locale(a, "de")
    t = await _trip_with_two_issues(a, db_session)
    plain = (await a.get(f"/api/trips/{t}/feasibility")).json()
    llm.script = [_ok([{"index": 0, "message": "Das sind 99 Stunden.", "suggestion": None}])]
    r = await a.post(f"/api/trips/{t}/feasibility/explain", {})
    assert r.json()["issues"][0]["ai_message"] is None
    assert r.json()["issues"][0]["message"] == plain[0]["message"]


def test_every_non_english_locale_has_a_language_name() -> None:
    from rumbo.common.locales import SUPPORTED_LOCALES
    from rumbo.planner.prompts import LANGUAGE_NAMES, with_language

    for locale in SUPPORTED_LOCALES:
        if locale == "en":
            assert with_language("S", locale) == "S"
        else:
            assert locale in LANGUAGE_NAMES
    assert LANGUAGE_NAMES["es"] == "Spanish" and LANGUAGE_NAMES["fr"] == "French"
    assert "Reply language: French." in with_language("S", "fr")
    assert with_language("S", "xx") == "S"


@pytest.mark.parametrize(("locale", "name"), [("es", "Spanish"), ("fr", "French")])
async def test_draft_prompt_names_language_for_es_fr_user(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, locale, name
) -> None:
    a, job, rid = await _start_with(make_actor, db_session, llm, locale)
    llm.script = [reply(draft_json())]
    await _run(db_session, job, FakeGeocoder(), FakeRouter(), rid)
    system = llm.requests[0].system
    assert system.startswith(SYSTEM_PROMPT) and name in system[len(SYSTEM_PROMPT) :]


@pytest.mark.parametrize(("locale", "name"), [("es", "Spanish"), ("fr", "French")])
async def test_reflow_prompt_names_language_for_es_fr_user(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, locale, name
) -> None:
    a, t, day, _ = await rf._setup(make_actor, db_session)
    await _set_locale(a, locale)
    await rf._reflow(
        a, db_session, llm, t, day, [reply(rf.reflow_json([rf.rs("Old two", keep=1)]))]
    )
    system = llm.requests[0].system
    assert name in system[len(REFLOW_SYSTEM_PROMPT) :]


@pytest.mark.parametrize(("locale", "name"), [("es", "Spanish"), ("fr", "French")])
async def test_wording_prompt_names_language_for_es_fr_user(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, locale, name
) -> None:
    from rumbo.planner import wording

    a = await make_actor("a@example.com")
    await save_key(a)
    await _set_locale(a, locale)
    t = await _trip_with_two_issues(a, db_session)
    llm.script = [_ok([])]
    await a.post(f"/api/trips/{t}/feasibility/explain", {})
    system = llm.requests[0].system
    assert name in system[len(wording.SYSTEM_PROMPT) :]


def test_numbers_guard_accepts_spanish_and_french_formats() -> None:
    plain = "Arrival on 2026-11-14 at 14:30; 2.5 h of driving; budget 1200 EUR."
    # decimal comma, thousands point (es) and narrow no-break space (fr), dd/mm/yyyy
    assert numbers_subset(plain, "Llegada el 14/11/2026 a las 14:30; 2,5 h de conducción.")
    assert numbers_subset(plain, "Presupuesto de 1.200 EUR")
    assert numbers_subset(plain, "Arrivée le 14/11/2026 à 14:30; 2,5 h de route.")
    assert numbers_subset(plain, "Budget de 1 200 EUR")
    assert numbers_subset("Arrival on 2026-11-04", "Llegada el 4/11/2026")
    # invented numbers or dates are still dropped
    assert not numbers_subset(plain, "Llegada el 15/11/2026")
    assert not numbers_subset(plain, "Arrivée le 14/12/2026")
    assert not numbers_subset(plain, "Arrivée le 30/11/2026")
    assert not numbers_subset(plain, "Conducción de 3,5 h")
    assert not numbers_subset(plain, "Budget de 1 300 EUR")
