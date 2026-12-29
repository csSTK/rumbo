import json
from datetime import UTC, datetime, timedelta
from typing import get_args

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.sync.schemas import TableName
from rumbo.sync.tables import TABLES
from tests.helpers.sync import _id, change, ids, invite, place_change, pull, push, seed, trip_change


def test_registry_covers_every_table_name() -> None:
    assert set(TABLES) == set(get_args(TableName))


async def test_requires_sign_in(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.client.cookies.clear()
    assert (await a.get("/api/sync")).status_code == 401


async def test_first_pull_is_empty_with_cursor(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    body = await pull(a)
    assert body["cursor"].endswith("Z") and body["memberships"] == []
    for table in get_args(TableName):
        assert body[table] == []


async def test_pull_after_push_returns_pushed_rows(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    body = await pull(a)
    assert ids(body["trips"]) == {s["trip"]}
    assert ids(body["days"]) == {s["day"]}
    assert ids(body["stops"]) == {s["s1"], s["s2"]}
    assert ids(body["places"]) == {s["place"]}
    assert body["memberships"] == [{"trip_id": s["trip"], "role": "owner"}]
    stops = {x["id"]: x for x in body["stops"]}
    assert stops[s["s1"]]["position"] == 0 and stops[s["s2"]]["position"] == 1
    assert stops[s["s1"]]["kind"] == "sight" and stops[s["s1"]]["version"] == 1
    assert body["places"][0]["longitude"] == -9.5


async def test_push_result_carries_the_server_row(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    r = await push(a, trip_change(t, title="Algarve"))
    result = r.json()["results"][0]
    assert result["status"] == "applied" and result["id"] == t
    assert result["row"]["title"] == "Algarve" and result["row"]["version"] == 1
    # Pull cursors are the only ones a client may adopt: a push cursor would skip other users.
    assert "cursor" not in r.json()


async def test_update_with_current_base_version_bumps_version(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t))
    r = await push(a, change("trips", t, {"title": "Algarve"}, base=1))
    res = r.json()["results"][0]
    assert r.status_code == 200 and res["status"] == "applied"
    assert res["row"]["title"] == "Algarve" and res["row"]["version"] == 2


async def test_unchanged_update_is_a_noop_without_version_bump(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t))
    r = await push(a, trip_change(t, base=1))
    res = r.json()["results"][0]
    assert res["status"] == "applied" and res["row"]["version"] == 1


async def test_stale_base_version_gets_409_with_server_row(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t))
    await push(a, change("trips", t, {"title": "Algarve"}, base=1))
    r = await push(a, change("trips", t, {"title": "Porto"}, base=1))
    assert r.status_code == 409
    res = r.json()["results"][0]
    assert res["status"] == "conflict"
    assert res["row"]["title"] == "Algarve" and res["row"]["version"] == 2
    # Nothing was applied.
    assert (await pull(a))["trips"][0]["title"] == "Algarve"


async def test_batch_is_per_row_conflicts_do_not_block_other_rows(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = _id(), _id()
    await push(a, trip_change(t1), trip_change(t2))
    await push(a, change("trips", t1, {"title": "New"}, base=1))
    r = await push(
        a,
        change("trips", t1, {"title": "Stale"}, base=1),
        change("trips", t2, {"title": "Fine"}, base=1),
    )
    assert r.status_code == 409
    assert [x["status"] for x in r.json()["results"]] == ["conflict", "applied"]
    titles = {t["id"]: t["title"] for t in (await pull(a))["trips"]}
    assert titles == {t1: "New", t2: "Fine"}


async def test_create_retry_is_idempotent(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t))
    r = await push(a, trip_change(t))
    res = r.json()["results"][0]
    assert r.status_code == 200 and res["status"] == "applied" and res["row"]["version"] == 1
    assert len((await pull(a))["trips"]) == 1


async def test_create_with_existing_id_but_other_content_conflicts(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t))
    r = await push(a, trip_change(t, title="Other"))
    assert r.status_code == 409
    assert r.json()["results"][0]["row"]["title"] == "Portugal"


async def test_delete_is_a_soft_delete_that_syncs(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    r = await push(a, change("stops", s["s1"], base=1, deleted=True))
    res = r.json()["results"][0]
    assert res["status"] == "applied" and res["row"]["deleted_at"] is not None
    body = await pull(a)
    stops = {x["id"]: x for x in body["stops"]}
    assert stops[s["s1"]]["deleted_at"] is not None
    # Positions of the remaining stop were closed up by the existing service rules.
    assert stops[s["s2"]]["position"] == 0 and stops[s["s2"]]["version"] == 2
    # Deleting again is idempotent.
    again = await push(a, change("stops", s["s1"], base=1, deleted=True))
    assert again.json()["results"][0]["status"] == "applied"


async def test_deleted_trip_is_returned_as_tombstone_and_dropped_from_memberships(  # type: ignore[no-untyped-def]
    make_actor,
) -> None:
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t))
    r = await push(a, change("trips", t, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied"
    body = await pull(a)
    assert body["trips"][0]["deleted_at"] is not None
    assert body["memberships"] == []


async def test_insert_position_keeps_positions_contiguous(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    new = _id()
    r = await push(
        a, change("stops", new, {"day_id": s["day"], "place_id": s["place"], "position": 0})
    )
    assert r.json()["results"][0]["status"] == "applied"
    stops = sorted((await pull(a))["stops"], key=lambda x: x["position"])
    assert [x["id"] for x in stops] == [new, s["s1"], s["s2"]]
    assert [x["position"] for x in stops] == [0, 1, 2]


async def test_move_stop_to_another_day_via_update(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    d2 = _id()
    await push(a, change("days", d2, {"trip_id": s["trip"]}))
    r = await push(a, change("stops", s["s1"], {"day_id": d2, "position": 0}, base=1))
    assert r.json()["results"][0]["status"] == "applied"
    stops = {x["id"]: x for x in (await pull(a))["stops"]}
    assert stops[s["s1"]]["day_id"] == d2 and stops[s["s2"]]["position"] == 0


async def test_route_legs_cannot_be_pushed(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    leg = change(
        "route_legs",
        _id(),
        {
            "trip_id": s["trip"],
            "from_stop_id": s["s1"],
            "to_stop_id": s["s2"],
            "mode": "drive",
            "distance_m": 1,
            "duration_s": 1,
        },
    )
    res = (await push(a, leg)).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "read_only"
    assert (await pull(a))["route_legs"] == []


async def test_route_legs_are_pulled(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    leg_id = _id()
    await db_session.execute(
        text(
            "INSERT INTO route_legs (id, trip_id, from_stop_id, to_stop_id, mode, distance_m,"
            " duration_s, toll_countries, computed_at) VALUES (:id, :t, :a, :b, 'drive', 10, 20,"
            " '{PT}', now())"
        ),
        {"id": leg_id, "t": s["trip"], "a": s["s1"], "b": s["s2"]},
    )
    await db_session.commit()
    legs = (await pull(a))["route_legs"]
    assert len(legs) == 1 and legs[0]["id"] == leg_id
    assert legs[0]["distance_m"] == 10 and legs[0]["toll_countries"] == ["PT"]


async def test_places_are_create_only(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    p = _id()
    assert (await push(a, place_change(p))).json()["results"][0]["status"] == "applied"
    again = (await push(a, place_change(p))).json()["results"][0]
    assert again["status"] == "applied"  # idempotent retry
    upd = (await push(a, change("places", p, {"name": "Hacked"}, base=1))).json()["results"][0]
    assert upd["status"] == "rejected" and upd["code"] == "read_only"
    dele = (await push(a, change("places", p, base=1, deleted=True))).json()["results"][0]
    assert dele["status"] == "rejected"
    clash = (await push(a, place_change(p, name="Other"))).json()["results"][0]
    assert clash["status"] == "rejected" and clash["row"] is None


async def test_place_creates_are_capped_per_request(make_actor, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    monkeypatch.setattr("rumbo.sync.tables.PLACES_PER_REQUEST", 3)
    a = await make_actor("cap@example.com")
    r = await push(a, *(place_change(_id()) for _ in range(5)))
    results = r.json()["results"]
    assert [x["status"] for x in results] == ["applied"] * 3 + ["retry"] * 2
    assert {x["code"] for x in results[3:]} == {"place_limit"}
    # Over-cap creates are retried, not refused: the rest of the batch is still processed and a
    # later request starts a fresh count.
    again = await push(a, place_change(_id()))
    assert again.json()["results"][0]["status"] == "applied"


async def test_place_creates_have_a_rolling_per_user_quota(make_actor) -> None:  # type: ignore[no-untyped-def]
    from rumbo.common.ratelimit import RateLimiter

    a = await make_actor("quota-a@example.com")
    b = await make_actor("quota-b@example.com")
    a.app.state.place_quota = b.app.state.place_quota = RateLimiter(2, 86400)
    first, retry = _id(), None
    assert (await push(a, place_change(first))).json()["results"][0]["status"] == "applied"
    assert (await push(a, place_change(_id()))).json()["results"][0]["status"] == "applied"
    over = (await push(a, place_change(_id()))).json()["results"][0]
    assert over["status"] == "retry" and over["code"] == "place_quota"
    # An idempotent retry of an existing place is not a new create.
    retry = (await push(a, place_change(first))).json()["results"][0]
    assert retry["status"] == "applied"
    # Other users have their own budget.
    assert (await push(b, place_change(_id()))).json()["results"][0]["status"] == "applied"


async def test_user_only_sees_rows_of_their_own_trips(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    sa = await seed(a)
    sb = await seed(b)
    body_a, body_b = await pull(a), await pull(b)
    assert ids(body_a["trips"]) == {sa["trip"]} and ids(body_b["trips"]) == {sb["trip"]}
    assert ids(body_a["days"]) == {sa["day"]} and ids(body_b["days"]) == {sb["day"]}
    assert ids(body_a["stops"]) == {sa["s1"], sa["s2"]}
    assert ids(body_b["stops"]) == {sb["s1"], sb["s2"]}
    # Places are shared, but only the ones the user's stops reference come back.
    assert ids(body_a["places"]) == {sa["place"]} and ids(body_b["places"]) == {sb["place"]}


async def test_cannot_write_or_probe_foreign_rows(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    s = await seed(a)
    attempts = [
        change("trips", s["trip"], {"title": "Mine now"}, base=1),
        change("trips", s["trip"], base=1, deleted=True),
        change("days", s["day"], {"title": "x"}, base=1),
        change("stops", s["s1"], {"notes": "x"}, base=1),
        change("days", _id(), {"trip_id": s["trip"]}),
        change("stops", _id(), {"day_id": s["day"], "place_id": s["place"]}),
        trip_change(s["trip"], title="Hijack"),  # create with someone else's id
    ]
    for attempt in attempts:
        res = (await push(b, attempt)).json()["results"][0]
        assert res["status"] == "rejected", attempt
        assert res["row"] is None, attempt
    assert (await pull(a))["trips"][0]["title"] == "Portugal"
    assert (await pull(b))["trips"] == []


async def test_viewer_cannot_write_editor_can_but_not_delete_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    editor = await make_actor("e@example.com")
    s = await seed(a)
    await invite(a, s["trip"], "v@example.com", "viewer")
    await invite(a, s["trip"], "e@example.com", "editor")

    seen = await pull(viewer)
    assert ids(seen["stops"]) == {s["s1"], s["s2"]}
    assert seen["memberships"] == [{"trip_id": s["trip"], "role": "viewer"}]

    for attempt in (
        change("trips", s["trip"], {"title": "x"}, base=1),
        change("stops", s["s1"], {"notes": "x"}, base=1),
        change("stops", _id(), {"day_id": s["day"], "place_id": s["place"]}),
        change("days", _id(), {"trip_id": s["trip"]}),
    ):
        res = (await push(viewer, attempt)).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "forbidden", attempt

    ok = (await push(editor, change("stops", s["s1"], {"notes": "hi"}, base=1))).json()
    assert ok["results"][0]["status"] == "applied"
    no = (await push(editor, change("trips", s["trip"], base=1, deleted=True))).json()
    assert no["results"][0]["status"] == "rejected" and no["results"][0]["code"] == "forbidden"


async def test_lost_access_shows_in_memberships(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    s = await seed(a)
    await invite(a, s["trip"], "b@example.com", "editor")
    first = await pull(b)
    assert [m["trip_id"] for m in first["memberships"]] == [s["trip"]]
    b_id = next(
        m["user_id"]
        for m in (await a.get(f"/api/trips/{s['trip']}/members")).json()
        if m["email"] == "b@example.com"
    )
    assert (await a.delete(f"/api/trips/{s['trip']}/members/{b_id}")).status_code == 204
    second = await pull(b, since=first["cursor"])
    assert second["memberships"] == []
    assert second["trips"] == [] and second["stops"] == []


async def test_cursor_returns_only_changes_after_it(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = _id(), _id()
    await push(a, trip_change(t1), trip_change(t2))
    # Age t1 far beyond the safety overlap; t2 stays recent.
    await db_session.execute(
        text("UPDATE trips SET updated_at = now() - interval '2 hours' WHERE id = :id"), {"id": t1}
    )
    await db_session.commit()
    cursor = (await pull(a))["cursor"]
    await db_session.execute(
        text("UPDATE trips SET updated_at = clock_timestamp() WHERE id = :id"), {"id": t2}
    )
    await db_session.commit()
    assert ids((await pull(a, since=cursor))["trips"]) == {t2}
    far_future = (datetime.now(UTC) + timedelta(days=1)).isoformat()
    assert (await pull(a, since=far_future))["trips"] == []


async def test_cursor_has_safety_overlap_for_late_commits(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t))
    cursor = (await pull(a))["cursor"]
    # A transaction that started before the cursor was issued but committed after it.
    await db_session.execute(
        text("UPDATE trips SET updated_at = :ts WHERE id = :id"),
        {"id": t, "ts": datetime.fromisoformat(cursor) - timedelta(seconds=1)},
    )
    await db_session.commit()
    assert ids((await pull(a, since=cursor))["trips"]) == {t}


async def test_newly_referenced_old_place_is_sent_with_the_new_stop(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    p2, s3 = _id(), _id()
    await push(a, place_change(p2, name="Old"))
    await db_session.execute(
        text("UPDATE places SET updated_at = now() - interval '2 hours' WHERE id = :id"), {"id": p2}
    )
    await db_session.commit()
    cursor = (await pull(a))["cursor"]
    await push(a, change("stops", s3, {"day_id": s["day"], "place_id": p2}))
    await db_session.execute(text("UPDATE stops SET updated_at = clock_timestamp()"))
    await db_session.commit()
    after = await pull(a, since=cursor)
    assert s3 in ids(after["stops"]) and p2 in ids(after["places"])


async def test_full_trips_ignores_the_cursor_for_those_trips(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    await db_session.execute(text("UPDATE trips SET updated_at = now() - interval '2 hours'"))
    await db_session.execute(text("UPDATE days SET updated_at = now() - interval '2 hours'"))
    await db_session.execute(text("UPDATE stops SET updated_at = now() - interval '2 hours'"))
    await db_session.commit()
    cursor = (await pull(a))["cursor"]
    assert (await pull(a, since=cursor))["trips"] == []
    full = await pull(a, since=cursor, full_trips=s["trip"])
    assert ids(full["trips"]) == {s["trip"]} and ids(full["stops"]) == {s["s1"], s["s2"]}
    # A foreign trip id is ignored.
    other = await pull(a, since=cursor, full_trips=_id())
    assert other["trips"] == []


async def test_invalid_cursor_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    assert (await a.get("/api/sync?since=yesterday")).status_code == 422
    assert (await a.get("/api/sync?since=2026-01-01T00:00:00")).status_code == 422  # no timezone


async def test_invalid_row_data_is_rejected_per_row(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    good, bad = _id(), _id()
    r = await push(a, trip_change(good), change("trips", bad, {"title": "", "travel_style": "x"}))
    assert r.status_code == 200
    assert [x["status"] for x in r.json()["results"]] == ["applied", "rejected"]
    assert r.json()["results"][1]["code"] == "invalid"


async def test_server_owned_fields_in_data_are_ignored(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    r = await push(
        a,
        trip_change(
            t, version=99, created_at="2000-01-01T00:00:00Z", deleted_at="2000-01-01T00:00:00Z"
        ),
    )
    row = r.json()["results"][0]["row"]
    assert row["version"] == 1 and row["deleted_at"] is None and row["id"] == t


async def test_unknown_table_and_oversized_batch_are_validation_errors(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    assert (await push(a, change("users", _id()))).status_code == 422
    assert (
        await a.post("/api/sync", {"changes": [trip_change(_id()) for _ in range(501)]})
    ).status_code == 422


async def _pull_all(actor, since: str | None, limit: int, **params):  # type: ignore[no-untyped-def]
    """Follow `next_page` until `has_more` is false; returns (pages, merged rows per table)."""
    pages = []
    after = None
    while True:
        page = await pull(actor, since, limit=limit, after=after, **params)
        pages.append(page)
        assert len(pages) < 100, "pagination does not terminate"
        if not page["has_more"]:
            break
        assert page["next_page"]
        after = page["next_page"]
    merged = {name: [r for p in pages for r in p[name]] for name in get_args(TableName)}
    return pages, merged


async def test_pull_without_more_rows_has_no_continuation(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await seed(a)
    body = await pull(a)
    assert body["has_more"] is False
    assert body["next_page"] is None


async def test_pull_pages_cover_every_row_exactly_once(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)  # 1 trip + 1 place + 1 day + 2 stops = 5 rows
    pages, merged = await _pull_all(a, None, limit=2)
    assert len(pages) == 3
    assert [sum(len(p[n]) for n in get_args(TableName)) for p in pages] == [2, 2, 1]
    assert ids(merged["trips"]) == {s["trip"]}
    assert ids(merged["places"]) == {s["place"]}
    assert ids(merged["days"]) == {s["day"]}
    assert ids(merged["stops"]) == {s["s1"], s["s2"]}
    all_ids = [r["id"] for n in get_args(TableName) for r in merged[n]]
    assert len(all_ids) == len(set(all_ids)) == 5


async def test_pull_pages_with_identical_timestamps_lose_no_rows(  # type: ignore[no-untyped-def]
    make_actor, db_session: AsyncSession
) -> None:
    a = await make_actor("a@example.com")
    s = await seed(a)
    await db_session.execute(text("UPDATE stops SET updated_at = '2026-01-01T00:00:00Z'"))
    await db_session.execute(text("UPDATE trips SET updated_at = '2026-01-01T00:00:00Z'"))
    await db_session.execute(text("UPDATE days SET updated_at = '2026-01-01T00:00:00Z'"))
    await db_session.execute(text("UPDATE places SET updated_at = '2026-01-01T00:00:00Z'"))
    await db_session.commit()
    _, merged = await _pull_all(a, None, limit=1)
    assert ids(merged["stops"]) == {s["s1"], s["s2"]}
    assert sum(len(v) for v in merged.values()) == 5


async def test_pull_pages_keep_the_cursor_filter_and_full_trips(  # type: ignore[no-untyped-def]
    make_actor, db_session: AsyncSession
) -> None:
    a = await make_actor("a@example.com")
    s = await seed(a)
    first = await pull(a)
    for stmt in (
        "UPDATE trips SET updated_at = now() - interval '2 hours'",
        "UPDATE days SET updated_at = now() - interval '2 hours'",
        "UPDATE stops SET updated_at = now() - interval '2 hours'",
        "UPDATE places SET updated_at = now() - interval '2 hours'",
    ):
        await db_session.execute(text(stmt))
    await db_session.commit()
    _, merged = await _pull_all(a, first["cursor"], limit=2)
    assert sum(len(v) for v in merged.values()) == 0
    _, merged = await _pull_all(a, first["cursor"], limit=2, full_trips=s["trip"])
    assert ids(merged["stops"]) == {s["s1"], s["s2"]}
    assert ids(merged["trips"]) == {s["trip"]}


async def test_pull_limit_is_validated_and_after_must_be_valid(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    for params in ({"limit": 0}, {"limit": 100000}, {"after": "nonsense"}):
        r = await a.client.get("/api/sync", params=params)
        assert r.status_code == 422, params


async def _insert_leg(db_session, s, leg_id, surface=False):  # type: ignore[no-untyped-def]
    cols = "id, trip_id, from_stop_id, to_stop_id, mode, distance_m, duration_s, toll_countries"
    vals = ":id, :t, :a, :b, 'drive', 10, 20, '{}'"
    if surface:
        cols, vals = cols + ", unpaved_m, has_ferry", vals + ", 1200, true"
    await db_session.execute(
        text(f"INSERT INTO route_legs ({cols}, computed_at) VALUES ({vals}, now())"),  # noqa: S608
        {"id": leg_id, "t": s["trip"], "a": s["s1"], "b": s["s2"]},
    )
    await db_session.commit()


async def test_route_legs_pull_unpaved_and_ferry(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    leg_id = _id()
    await _insert_leg(db_session, s, leg_id, surface=True)
    leg = (await pull(a))["route_legs"][0]
    assert leg["unpaved_m"] == 1200 and leg["has_ferry"] is True


async def test_route_legs_pull_null_unpaved_and_ferry_for_old_legs(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    await _insert_leg(db_session, s, _id())
    leg = (await pull(a))["route_legs"][0]
    assert leg["unpaved_m"] is None and leg["has_ferry"] is None


async def test_route_legs_pull_low_emission_zones(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    leg_id = _id()
    await _insert_leg(db_session, s, leg_id)
    assert (await pull(a))["route_legs"][0]["low_emission_zones"] is None
    zone = {"osm_ref": "relation/1", "name": "Z", "country_code": "ES", "website": None}
    await db_session.execute(
        text("UPDATE route_legs SET low_emission_zones = CAST(:z AS jsonb) WHERE id = :id"),
        {"z": json.dumps([zone]), "id": leg_id},
    )
    await db_session.commit()
    assert (await pull(a))["route_legs"][0]["low_emission_zones"] == [zone]


async def test_route_legs_push_cannot_set_low_emission_zones(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    leg = change(
        "route_legs",
        _id(),
        {
            "trip_id": s["trip"],
            "from_stop_id": s["s1"],
            "to_stop_id": s["s2"],
            "mode": "drive",
            "distance_m": 1,
            "duration_s": 1,
            "low_emission_zones": [],
        },
    )
    res = (await push(a, leg)).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "read_only"
    assert (await pull(a))["route_legs"] == []
