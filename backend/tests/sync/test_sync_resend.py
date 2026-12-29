"""A resent update whose first answer was lost is a repeat, not a conflict."""

from tests.helpers.sync import _id, _two_user_trip, change, push, seed


async def test_resent_time_update_with_old_base_version_applies_without_bump(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    first = (await push(a, change("stops", s["s1"], {"planned_arrival": "09:00"}, base=1))).json()[
        "results"
    ][0]
    assert first["status"] == "applied" and first["row"]["version"] == 2
    assert first["row"]["planned_arrival"] == "09:00:00"
    again = (await push(a, change("stops", s["s1"], {"planned_arrival": "09:00"}, base=1))).json()[
        "results"
    ][0]
    assert again["status"] == "applied", again
    assert again["row"]["version"] == 2


async def test_resent_time_with_other_value_still_conflicts(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    await push(a, change("stops", s["s1"], {"planned_arrival": "09:00"}, base=1))
    other = (await push(a, change("stops", s["s1"], {"planned_arrival": "10:00"}, base=1))).json()[
        "results"
    ][0]
    assert other["status"] == "conflict"


async def test_resent_check_with_old_base_version_applies_without_bump(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    item = _id()
    created = (
        await push(a, change("checklist_items", item, {"trip_id": t, "title": "Passport"}))
    ).json()["results"][0]
    assert created["status"] == "applied"
    base = created["row"]["version"]
    body = {"trip_id": t, "title": "Passport", "checked_at": "2026-01-01T10:00:00Z"}
    first = (await push(a, change("checklist_items", item, body, base))).json()["results"][0]
    assert first["status"] == "applied" and first["row"]["checked_at"] is not None
    again = (await push(a, change("checklist_items", item, body, base))).json()["results"][0]
    assert again["status"] == "applied", again
    assert again["row"]["version"] == first["row"]["version"]
    assert again["row"]["checked_at"] == first["row"]["checked_at"]
