"""A NUL or lone surrogate in a sync push is cleaned per change; the push never fails or 500s."""

import json

from tests.helpers.sync import _id, change, place_change, push, seed


async def test_push_with_nul_day_title_is_cleaned_and_applied(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    d2, other = _id(), _id()
    changes = [
        change("days", d2, {"trip_id": s["trip"], "title": "Da\x00y \udc00two"}),
        place_change(other, name="Cabo\x00 da Roca"),
    ]
    # json.dumps escapes the lone surrogate as \udc00, as a browser would
    r = await a.client.post(
        "/api/sync",
        content=json.dumps({"changes": changes}),
        headers={**a._headers(), "content-type": "application/json"},
    )
    assert r.status_code == 200, r.text
    first, second = r.json()["results"]
    assert first["status"] == "applied", first
    assert first["row"]["title"] == "Day two"
    assert second["status"] == "applied", second
    assert second["row"]["name"] == "Cabo da Roca"


async def test_nul_in_stop_notes_is_cleaned_and_does_not_block_the_other_changes(
    make_actor,
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    r = await push(
        a,
        change("stops", s["s1"], {"notes": "a\x00b"}, base=1),
        change("days", s["day"], {"title": "Renamed"}, base=1),
    )
    assert r.status_code == 200, r.text
    first, second = r.json()["results"]
    assert first["status"] == "applied" and first["row"]["notes"] == "ab", first
    assert second["status"] == "applied" and second["row"]["title"] == "Renamed", second


def test_nested_nul_in_change_data_is_stripped_by_the_schema() -> None:
    from rumbo.sync.schemas import SyncChange

    c = SyncChange(table="stops", id=_id(), data={"a": ["x\x00", {"k\x00": "y\udc00"}]})
    assert c.data == {"a": ["x", {"k": "y"}]}
