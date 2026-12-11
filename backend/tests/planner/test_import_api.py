"""POST /trips/{id}/planner-runs/import: pasted text or an uploaded file starts an import run."""

import dataclasses
import uuid

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.models import AiUsage
from rumbo.config import Settings
from rumbo.planner import file_text, importer, runs
from rumbo.planner.draft import run_draft
from rumbo.planner.models import PlannerRun
from tests.assistant.conftest import reply
from tests.helpers.ai import save_key
from tests.helpers.planner import FakeLodgingSearch, FakeRouter
from tests.helpers.trips import _day, _days
from tests.planner.test_file_text import blank_pdf, text_pdf
from tests.planner.test_import import POST, _Geo, blog_import


@pytest.fixture(autouse=True)
def _scripted_llm(llm):  # type: ignore[no-untyped-def]
    """Saving a key validates it with the provider: never over the network."""
    return llm


PLAN = "Day 1: Lisbon, Alfama. Day 2: Sintra, Pena Palace."


def url(t: str) -> str:
    return f"/api/trips/{t}/planner-runs/import"


async def _actor(make_actor, email: str = "a@example.com", key: bool = True):  # type: ignore[no-untyped-def]
    a = await make_actor(email)
    if key:
        await save_key(a)
    t = (await a.post("/api/trips", {"title": "Portugal", "travel_style": "city_trip"})).json()
    return a, t["id"]


async def _post_file(a, t: str, name: str, data: bytes, ctype: str = "text/plain"):  # type: ignore[no-untyped-def]
    return await a.client.post(url(t), files={"file": (name, data, ctype)}, headers=a._headers())


async def _usage(db: AsyncSession) -> list[str]:
    return list((await db.scalars(select(AiUsage.feature))).all())


async def _no_run_started(a, db: AsyncSession, t: str) -> None:  # type: ignore[no-untyped-def]
    assert a.jobs == []
    assert (await a.get(f"/api/trips/{t}/planner-runs")).json() == []
    assert await _usage(db) == []


# --- starting a run -------------------------------------------------------------------------


async def test_pasted_text_starts_an_import_run(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await a.post(url(t), {"text": f"  {POST} "})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["kind"] == "import" and body["status"] == "running"
    assert body["prompt"] == "" and body["proposal"] is None
    [job] = a.jobs
    assert job.feature == "import" and job.run_id == uuid.UUID(body["id"])
    assert job.repair_rounds == 0 and POST in job.first_turn and job.reservation is not None
    assert await _usage(db_session) == ["import"]


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("plan.txt", PLAN.encode()),
        ("plan.md", f"# Plan\n{PLAN}".encode()),
        ("plan.pdf", text_pdf("Day 1 Lisbon Alfama")),
    ],
)
async def test_each_file_type_starts_a_run(make_actor, name: str, data: bytes) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await _post_file(a, t, name, data)
    assert r.status_code == 201, r.text
    assert r.json()["kind"] == "import" and r.json()["prompt"] == name
    [job] = a.jobs
    assert ("Alfama" in job.first_turn) and job.feature == "import"


@pytest.mark.parametrize("name", ["photo.jpg", "plan.docx", "plan"])
async def test_wrong_file_type_is_415(make_actor, db_session, name: str) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await _post_file(a, t, name, b"x", "application/octet-stream")
    assert r.status_code == 415 and r.json()["code"] == file_text.UNSUPPORTED_FILE_TYPE
    await _no_run_started(a, db_session, t)


async def test_file_over_the_cap_is_413(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await _post_file(a, t, "plan.txt", b"a" * (file_text.MAX_FILE_BYTES + 1))
    assert r.status_code == 413
    await _no_run_started(a, db_session, t)


async def test_overlong_pasted_text_is_413_with_its_code(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await a.post(url(t), {"text": "x" * 61_000})
    assert r.status_code == 413 and r.json()["code"] == "import_text_too_long"
    await _no_run_started(a, db_session, t)


async def test_empty_text_is_422_with_its_code(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await a.post(url(t), {"text": "  \n "})
    assert r.status_code == 422 and r.json()["code"] == "import_text_empty"
    await _no_run_started(a, db_session, t)


@pytest.mark.parametrize(
    ("data", "code"),
    [
        (blank_pdf(password="secret"), file_text.PDF_ENCRYPTED),  # noqa: S106
        (b"%PDF-1.4 garbage", file_text.PDF_INVALID),
        (blank_pdf(), file_text.PDF_NO_TEXT),
    ],
)
async def test_unreadable_pdf_gives_its_code_and_no_llm_call(  # type: ignore[no-untyped-def]
    make_actor, db_session, data: bytes, code: str
) -> None:
    a, t = await _actor(make_actor)
    r = await _post_file(a, t, "plan.pdf", data, "application/pdf")
    assert r.status_code == 422 and r.json()["code"] == code
    await _no_run_started(a, db_session, t)


@pytest.mark.parametrize("body", [{"text": "a", "extra": 1}, {}, {"text": 5}])
async def test_bad_json_is_422(make_actor, body: dict) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    assert (await a.post(url(t), body)).status_code == 422
    assert a.jobs == []


async def test_multipart_without_a_file_part_is_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await a.client.post(
        url(t), data={"note": "x"}, files={"x": ("a.txt", b"y")}, headers=a._headers()
    )
    assert r.status_code == 422
    assert a.jobs == []


async def test_a_second_file_part_is_refused(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    files = [("file", ("a.txt", PLAN.encode())), ("file", ("b.txt", PLAN.encode()))]
    r = await a.client.post(url(t), files=files, headers=a._headers())
    assert r.status_code == 422
    assert a.jobs == []


async def test_oversized_non_file_part_is_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await a.client.post(
        url(t),
        data={"note": "t" * (1024 * 1024 + 1)},
        files={"file": ("a.txt", PLAN.encode())},
        headers=a._headers(),
    )
    assert r.status_code == 422
    assert a.jobs == []


async def test_declared_oversize_body_is_413_before_reading(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    big = b"a" * (file_text.MAX_FILE_BYTES + 200 * 1024)
    r = await _post_file(a, t, "plan.txt", big)
    assert r.status_code == 413 and a.jobs == []


# --- access ---------------------------------------------------------------------------------


async def test_requires_a_session(make_actor, client) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await client.post(url(t), json={"text": PLAN})
    assert r.status_code == 401


async def test_no_key_gives_the_require_ai_error(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor, key=False)
    r = await a.post(url(t), {"text": PLAN})
    assert r.status_code == 403 and r.json()["code"] == "AI_KEY_REQUIRED"
    await _no_run_started(a, db_session, t)


async def test_foreign_trip_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    b = await make_actor("b@example.com")
    await save_key(b)
    assert (await b.post(url(t), {"text": PLAN})).status_code == 404
    assert (await _post_file(b, t, "plan.txt", PLAN.encode())).status_code == 404
    assert a.jobs == [] and b.jobs == []  # type: ignore[attr-defined]
    assert await _usage(db_session) == []


async def test_viewer_is_403(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    v = await make_actor("v@example.com")
    await save_key(v)
    r = await a.post(f"/api/trips/{t}/members", {"email": "v@example.com", "role": "viewer"})
    assert r.status_code == 201, r.text
    [inv] = (await v.get("/api/invites")).json()
    assert (await v.post(f"/api/invites/{inv['id']}/accept", {})).status_code == 200
    assert (await v.post(url(t), {"text": PLAN})).status_code == 403
    assert v.jobs == [] and await _usage(db_session) == []  # type: ignore[attr-defined]


async def test_generic_create_still_refuses_the_import_kind(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    r = await a.post(f"/api/trips/{t}/planner-runs", {"kind": "import", "prompt": "x"})
    assert r.status_code == 422


# --- limits ---------------------------------------------------------------------------------


async def test_daily_import_limit_is_429_and_leaves_the_draft_limit_alone(  # type: ignore[no-untyped-def]
    make_actor, db_session, settings: Settings
) -> None:
    settings.ai_daily_limit_import = 1
    a, t = await _actor(make_actor)
    assert (await a.post(url(t), {"text": PLAN})).status_code == 201
    r = await a.post(url(t), {"text": PLAN})
    assert r.status_code == 429 and r.json()["code"] == "AI_DAILY_LIMIT"
    assert await _usage(db_session) == ["import"]
    # the draft limit is separate: a draft still starts
    assert (await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})).status_code == 201
    assert sorted(await _usage(db_session)) == ["draft", "import"]


async def test_import_does_not_use_up_the_draft_limit(
    make_actor, db_session, settings: Settings
) -> None:  # type: ignore[no-untyped-def]
    settings.ai_daily_limit_drafts = 1
    a, t = await _actor(make_actor)
    assert (await a.post(url(t), {"text": PLAN})).status_code == 201
    assert (await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})).status_code == 201


async def test_running_cap_is_409_and_releases_the_reservation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    for _ in range(runs.MAX_RUNNING_IMPORTS):
        assert (await a.post(url(t), {"text": PLAN})).status_code == 201
    r = await a.post(url(t), {"text": PLAN})
    assert r.status_code == 409 and "already running" in r.text
    assert await _usage(db_session) == ["import"] * runs.MAX_RUNNING_IMPORTS
    # the draft cap is independent
    assert (await a.post(f"/api/trips/{t}/planner-runs", {"prompt": "x"})).status_code == 201


async def test_run_failing_before_the_llm_call_releases_its_reservation(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _actor(make_actor)
    assert (await a.post(url(t), {"text": PLAN})).status_code == 201
    assert await importer.start_import(db_session, _fake_job(a.jobs[0]), "   ") is None
    run = (await db_session.scalars(select(PlannerRun))).one()
    await db_session.refresh(run)
    assert run.status == "failed" and run.kind == "import"
    assert llm.requests == [] and await _usage(db_session) == []


async def test_stale_import_run_is_failed_by_the_recovery_job(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from datetime import UTC, datetime, timedelta

    a, t = await _actor(make_actor)
    assert (await a.post(url(t), {"text": PLAN})).status_code == 201
    n = await runs.fail_stale_runs(
        db_session, datetime.now(UTC) + timedelta(minutes=1), "stale", "x"
    )
    await db_session.commit()
    assert n == 1
    run = (await db_session.scalars(select(PlannerRun))).one()
    await db_session.refresh(run)
    assert run.status == "failed"


# --- the pipeline and apply -----------------------------------------------------------------


def _fake_job(job):  # type: ignore[no-untyped-def]
    return dataclasses.replace(
        job,
        geocoder=_Geo(missing=("Nowhere",)),
        router=FakeRouter(),
        lodging_search=FakeLodgingSearch(),
    )


async def _proposed(a, t: str, db: AsyncSession, llm, text: str = POST) -> dict:  # type: ignore[no-untyped-def]
    r = await a.post(url(t), {"text": text})
    assert r.status_code == 201, r.text
    llm.script = [reply(blog_import())]
    await run_draft(db, _fake_job(a.jobs[-1]))
    run = (await a.get(f"/api/trips/{t}/planner-runs/{r.json()['id']}")).json()
    assert run["status"] == "proposed", run
    return run


async def test_apply_appends_the_imported_days_after_existing_ones_with_stays(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, t = await _actor(make_actor)
    await _day(a, t, title="Mine")
    run = await _proposed(a, t, db_session, llm, "Day 1 Lisbon Alfama, Day 2 Sintra")
    # make every flagged stop resolvable: drop stops without a place, as the review would
    proposal = run["proposal"]
    for day in proposal["days"]:
        day["stops"] = [s for s in day["stops"] if not s["unresolved"]]
    row = await db_session.get(PlannerRun, uuid.UUID(run["id"]))
    assert row is not None
    row.proposal = proposal
    await db_session.commit()
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "applied"
    days = await _days(a, t)
    assert [d["title"] for d in days] == ["Mine", "Lisbon", "Sintra"]
    stays = (await a.get(f"/api/trips/{t}/stays")).json()
    assert [(s["position"], s["nights"]) for s in stays] == [(0, 1), (1, 1)]
    by_stay = {d["title"]: d["stay_id"] for d in days}
    assert by_stay["Mine"] is None and by_stay["Lisbon"] == stays[0]["id"]
    assert by_stay["Sintra"] == stays[1]["id"]


async def test_apply_one_day_of_an_import(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    run = await _proposed(a, t, db_session, llm)
    proposal = run["proposal"]
    for day in proposal["days"]:
        day["stops"] = [s for s in day["stops"] if not s["unresolved"]]
    row = await db_session.get(PlannerRun, uuid.UUID(run["id"]))
    assert row is not None
    row.proposal = proposal
    await db_session.commit()
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {"days": [0]})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "proposed" and r.json()["applied_days"] == [0]
    assert [d["title"] for d in await _days(a, t)] == ["Lisbon"]
    assert await db_session.scalar(select(func.count()).select_from(PlannerRun)) == 1


async def test_filename_with_a_nul_is_cleaned_before_it_is_stored(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t = await _actor(make_actor)
    # httpx percent-encodes control characters, so build the multipart body by hand
    body = (
        b'--B\r\nContent-Disposition: form-data; name="file"; filename="pl\x00an.txt"\r\n'
        b"Content-Type: text/plain\r\n\r\n" + PLAN.encode() + b"\r\n--B--\r\n"
    )
    r = await a.client.post(
        url(t),
        content=body,
        headers={**a._headers(), "content-type": "multipart/form-data; boundary=B"},
    )
    assert r.status_code == 201, r.text
    assert r.json()["prompt"] == "plan.txt"


async def test_owner_password_only_pdf_starts_a_run(make_actor) -> None:  # type: ignore[no-untyped-def]
    import io

    from pypdf import PdfWriter

    w = PdfWriter(clone_from=io.BytesIO(text_pdf("Day 1 Lisbon Alfama")))
    w.encrypt("", owner_password="owner")  # noqa: S106
    out = io.BytesIO()
    w.write(out)
    a, t = await _actor(make_actor)
    r = await _post_file(a, t, "plan.pdf", out.getvalue(), "application/pdf")
    assert r.status_code == 201, r.text


async def test_unexpected_error_building_the_prompt_fails_the_run_and_releases_the_reservation(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, monkeypatch
) -> None:
    from rumbo.planner.draft import TripSnapshot

    def boom(self) -> None:  # type: ignore[no-untyped-def]
        raise RuntimeError("secret detail")

    monkeypatch.setattr(TripSnapshot, "for_prompt", boom)
    a, t = await _actor(make_actor)
    r = await a.post(url(t), {"text": PLAN})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["status"] == "failed" and body["error_code"] == "unexpected"
    assert "secret" not in r.text
    assert a.jobs == [] and llm.requests == []
    assert await _usage(db_session) == []
