"""One user's quick stay edits, replayed like the client's outbox pushes them (stays before days,
deletes first, positions ascending, every base version from the user's last pull): no conflicts.

The server shifts the other rows when it inserts, moves or deletes a day or stay (bumping their
versions), so the client's own follow-up position writes arrive with a stale base version but
ask for what the row already is."""

import uuid

from rumbo.trips.models import Place
from tests.helpers.sync import _id, change, pull, push, trip_change


async def _place(db_session) -> str:  # type: ignore[no-untyped-def]
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    return str(place.id)


async def _seed(a, db_session):  # type: ignore[no-untyped-def]
    """Trip with stay A (a1, a2) and stay B (b1, b2); returns the ids."""
    place = await _place(db_session)
    t, sa, sb = _id(), _id(), _id()
    days = {k: _id() for k in ("a1", "a2", "b1", "b2")}
    r = await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date="2027-05-04"),
        change("stays", sa, {"trip_id": t, "place_id": place, "nights": 2, "position": 0}),
        change("stays", sb, {"trip_id": t, "place_id": place, "nights": 2, "position": 1}),
        *(
            change(
                "days",
                id,
                {"trip_id": t, "stay_id": sa if k[0] == "a" else sb, "position": i},
            )
            for i, (k, id) in enumerate(days.items())
        ),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    return place, t, sa, sb, days


async def _versions(a) -> dict[str, int]:  # type: ignore[no-untyped-def]
    body = await pull(a)
    return {r["id"]: r["version"] for k in ("trips", "stays", "days") for r in body[k]}


def _statuses(r) -> list[str]:  # type: ignore[no-untyped-def]
    return [x["status"] for x in r.json()["results"]]


def _live(body: dict, table: str) -> list[dict]:  # type: ignore[type-arg]
    return sorted((r for r in body[table] if r["deleted_at"] is None), key=lambda r: r["position"])


async def test_nights_plus_five_then_pushed_in_one_batch_has_no_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    place, t, sa, sb, days = await _seed(a, db_session)
    v = await _versions(a)
    new = [_id() for _ in range(5)]
    r = await push(
        a,
        change("trips", t, {"end_date": "2027-05-09"}, v[t]),
        change("stays", sa, {"nights": 7}, v[sa]),
        *(
            change("days", d, {"trip_id": t, "stay_id": sa, "position": 2 + i})
            for i, d in enumerate(new)
        ),
        change("days", days["b1"], {"position": 7}, v[days["b1"]]),
        change("days", days["b2"], {"position": 8}, v[days["b2"]]),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    body = await pull(a)
    live = _live(body, "days")
    assert [d["id"] for d in live] == [days["a1"], days["a2"], *new, days["b1"], days["b2"]]
    assert [d["position"] for d in live] == list(range(9))
    stays = {s["id"]: s for s in body["stays"]}
    assert stays[sa]["nights"] == 7 and stays[sb]["nights"] == 2


async def test_moving_a_stay_with_its_days_has_no_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, t, sa, sb, days = await _seed(a, db_session)
    v = await _versions(a)
    r = await push(
        a,
        change("stays", sb, {"position": 0}, v[sb]),
        change("stays", sa, {"position": 1}, v[sa]),
        change("days", days["b1"], {"position": 0}, v[days["b1"]]),
        change("days", days["b2"], {"position": 1}, v[days["b2"]]),
        change("days", days["a1"], {"position": 2}, v[days["a1"]]),
        change("days", days["a2"], {"position": 3}, v[days["a2"]]),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    body = await pull(a)
    assert [s["id"] for s in _live(body, "stays")] == [sb, sa]
    assert [d["id"] for d in _live(body, "days")] == [
        days["b1"],
        days["b2"],
        days["a1"],
        days["a2"],
    ]


async def test_deleting_a_stay_but_keeping_its_days_has_no_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, t, sa, sb, days = await _seed(a, db_session)
    v = await _versions(a)
    r = await push(
        a,
        change("days", days["a1"], {"stay_id": None}, v[days["a1"]]),
        change("days", days["a2"], {"stay_id": None}, v[days["a2"]]),
        change("stays", sa, None, v[sa], deleted=True),
        change("stays", sb, {"position": 0}, v[sb]),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    body = await pull(a)
    assert [s["id"] for s in _live(body, "stays")] == [sb]
    assert {d["id"]: d["stay_id"] for d in _live(body, "days")} == {
        days["a1"]: None,
        days["a2"]: None,
        days["b1"]: sb,
        days["b2"]: sb,
    }
    # The remaining stay's nights equal its live days, and the days are numbered 0..n-1.
    assert [(s["nights"]) for s in _live(body, "stays")] == [2]
    assert [d["position"] for d in _live(body, "days")] == [0, 1, 2, 3]


async def test_shrinking_nights_and_removing_the_day_has_no_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, t, sa, sb, days = await _seed(a, db_session)
    v = await _versions(a)
    r = await push(
        a,
        change("trips", t, {"end_date": "2027-05-03"}, v[t]),
        change("stays", sa, {"nights": 1}, v[sa]),
        change("days", days["a2"], None, v[days["a2"]], deleted=True),
        change("days", days["b1"], {"position": 1}, v[days["b1"]]),
        change("days", days["b2"], {"position": 2}, v[days["b2"]]),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    assert [d["position"] for d in _live(await pull(a), "days")] == [0, 1, 2]


async def test_stale_edit_that_changes_the_row_still_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, t, sa, sb, days = await _seed(a, db_session)
    v = await _versions(a)
    r = await push(a, change("days", days["a1"], {"title": "Mine"}, v[days["a1"]]))
    assert _statuses(r) == ["applied"]
    r = await push(a, change("days", days["a1"], {"title": "Other"}, v[days["a1"]]))
    assert _statuses(r) == ["conflict"]


async def test_stale_no_op_update_of_a_deleted_row_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, t, sa, sb, days = await _seed(a, db_session)
    v = await _versions(a)
    r = await push(a, change("days", days["b2"], None, v[days["b2"]], deleted=True))
    assert _statuses(r) == ["applied"]
    r = await push(
        a,
        change("days", days["b2"], {"title": None}, v[days["b2"]]),
        change("days", days["b2"], {"position": 3}, v[days["b2"]]),
    )
    assert _statuses(r) == ["conflict", "conflict"], r.text


async def test_stale_no_op_update_keeps_the_role_and_visibility_checks(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    outsider = await make_actor("o@example.com")
    _, t, sa, sb, days = await _seed(a, db_session)
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    # Bump both rows, so base 1 is stale, then ask for values they already have.
    r = await push(
        a,
        change("days", days["a1"], {"title": "x"}, 1),
        change("stays", sa, {"notes": "x"}, 1),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    stale = [
        change("days", days["a1"], {"position": 0}, 1),
        change("stays", sa, {"nights": 2}, 1),
    ]
    r = await push(viewer, *stale)
    assert [x["status"] for x in r.json()["results"]] == ["rejected", "rejected"], r.text
    assert {x["code"] for x in r.json()["results"]} == {"forbidden"}
    r = await push(outsider, *stale)
    assert [x["status"] for x in r.json()["results"]] == ["rejected", "rejected"], r.text
    assert {x["code"] for x in r.json()["results"]} == {"not_found"}


async def test_second_nights_decrement_on_the_first_pushs_version_has_no_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """'One night fewer' pushes the stay (nights N-1) and the day delete; the server's day delete
    must not bump the stay again, or the next tap (based on the version in the push result,
    before any pull) is refused."""
    a = await make_actor("a@example.com")
    place = await _place(db_session)
    t, s = _id(), _id()
    d = [_id() for _ in range(3)]
    r = await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date="2027-05-03"),
        change("stays", s, {"trip_id": t, "place_id": place, "nights": 3, "position": 0}),
        *(change("days", d[i], {"trip_id": t, "stay_id": s, "position": i}) for i in range(3)),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    v = await _versions(a)
    r = await push(
        a,
        change("trips", t, {"end_date": "2027-05-02"}, v[t]),
        change("stays", s, {"nights": 2}, v[s]),
        change("days", d[2], None, v[d[2]], deleted=True),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    results = {x["id"]: x for x in r.json()["results"]}
    stay_version = results[s]["row"]["version"]
    trip_version = results[t]["row"]["version"]
    r = await push(
        a,
        change("trips", t, {"end_date": "2027-05-01"}, trip_version),
        change("stays", s, {"nights": 1}, stay_version),
        change("days", d[1], None, v[d[1]], deleted=True),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    body = await pull(a)
    assert [x["nights"] for x in body["stays"] if x["id"] == s] == [1]
