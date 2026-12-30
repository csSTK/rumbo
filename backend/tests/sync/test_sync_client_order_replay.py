"""Stay deletes and moves replayed in the client's real send order (see sync.ts): day deletes go
farthest first, a stay delete after the day changes, and only the moved stay's entry carries
`move_days`; its renumbered siblings and day positions follow in the next push."""

import uuid

import pytest

from rumbo.trips.models import Place
from tests.helpers.sync import _id, change, pull, push, trip_change


async def _seed(a, db_session, layout: list[str]):  # type: ignore[no-untyped-def]
    """One day per letter of `layout`; equal letters share a stay, 'x' is a day without one."""
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    t = _id()
    letters = [k for k in dict.fromkeys(layout) if k != "x"]
    stays = {k: _id() for k in letters}
    names = [f"{k}{layout[:i].count(k) + 1}" for i, k in enumerate(layout)]
    days = {n: _id() for n in names}
    r = await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date=f"2027-05-{len(layout):02d}"),
        *(
            change(
                "stays",
                stays[k],
                {
                    "trip_id": t,
                    "place_id": str(place.id),
                    "nights": layout.count(k),
                    "position": i,
                },
            )
            for i, k in enumerate(letters)
        ),
        *(
            change("days", days[n], {"trip_id": t, "stay_id": stays.get(n[0]), "position": i})
            for i, n in enumerate(names)
        ),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    body = await pull(a)
    v = {r_["id"]: r_["version"] for k in ("trips", "stays", "days") for r_ in body[k]}
    return t, stays, days, v


async def _applied(a, *changes) -> None:  # type: ignore[no-untyped-def]
    r = await push(a, *changes)
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * len(changes), r.text


async def _state(a, stays, days):  # type: ignore[no-untyped-def]
    body = await pull(a)

    def live(table: str) -> list[dict]:  # type: ignore[type-arg]
        rows = [r for r in body[table] if r["deleted_at"] is None]
        return sorted(rows, key=lambda r: r["position"])

    stay_name = {v: k for k, v in stays.items()}
    day_name = {v: k for k, v in days.items()}
    got = live("days")
    assert [d["position"] for d in got] == list(range(len(got)))
    return (
        [stay_name[s["id"]] for s in live("stays")],
        [day_name[d["id"]] for d in got],
        [stay_name.get(d["stay_id"], "-") for d in got],
    )


@pytest.mark.parametrize("gone", ["a", "b"], ids=["first", "middle"])
@pytest.mark.parametrize("delete_days", [False, True], ids=["keep-days", "delete-days"])
async def test_deleting_a_stay_in_the_client_send_order_has_no_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session, gone: str, delete_days: bool
) -> None:
    a = await make_actor("a@example.com")
    layout = ["a", "a", "b", "b", "c", "c"]
    t, stays, days, v = await _seed(a, db_session, layout)
    left = [k for k in "abc" if k != gone]
    own = [n for n in days if n[0] == gone]
    rest = [n for n in days if n[0] != gone]
    renumbered = [
        change("stays", stays[k], {"position": i}, v[stays[k]])
        for i, k in enumerate(left)
        if "abc".index(k) != i
    ]
    if delete_days:
        day_changes = [
            change("days", days[n], None, v[days[n]], deleted=True) for n in reversed(own)
        ] + [
            change("days", days[n], {"position": i}, v[days[n]])
            for i, n in enumerate(rest)
            if list(days).index(n) != i
        ]
        first = [change("trips", t, {"end_date": "2027-05-04"}, v[t])]
    else:
        day_changes = [change("days", days[n], {"stay_id": None}, v[days[n]]) for n in own]
        first = []
    await _applied(
        a,
        *first,
        *renumbered,
        *day_changes,
        change("stays", stays[gone], None, v[stays[gone]], deleted=True),
    )
    order, got_days, got_stays = await _state(a, stays, days)
    assert order == left
    assert got_days == (rest if delete_days else list(days))
    assert got_stays == [n[0] if n[0] != gone else "-" for n in got_days]


@pytest.mark.parametrize(
    ("layout", "moved", "to", "after"),
    [
        (["a", "a", "x", "b", "b"], "a", 1, ["x1", "b1", "b2", "a1", "a2"]),
        (["a", "a", "x", "b", "b"], "b", 0, ["b1", "b2", "a1", "a2", "x1"]),
    ],
    ids=["down", "up"],
)
async def test_moving_a_stay_across_a_day_without_one_matches_the_client_order(  # type: ignore[no-untyped-def]
    make_actor, db_session, layout: list[str], moved: str, to: int, after: list[str]
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, v = await _seed(a, db_session, layout)
    other = "b" if moved == "a" else "a"
    first = change("stays", stays[moved], {"position": to, "move_days": True}, v[stays[moved]])
    await _applied(a, first)
    await _applied(
        a,
        change("stays", stays[other], {"position": 1 - to}, v[stays[other]]),
        *(
            change("days", days[n], {"position": i}, v[days[n]])
            for i, n in enumerate(after)
            if list(days).index(n) != i
        ),
    )
    order, got_days, _ = await _state(a, stays, days)
    assert order == ([moved, other] if to == 0 else [other, moved])
    assert got_days == after
    # The answer got lost: the same move again changes nothing and still applies.
    before = await pull(a)
    await _applied(a, first)
    after_replay = await pull(a)
    for table in ("stays", "days"):
        assert {r["id"]: r["version"] for r in after_replay[table]} == {
            r["id"]: r["version"] for r in before[table]
        }


async def test_a_stay_position_without_move_days_never_moves_days(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, v = await _seed(a, db_session, ["a", "a", "b", "b"])
    await _applied(a, change("stays", stays["b"], {"position": 0}, v[stays["b"]]))
    order, got_days, _ = await _state(a, stays, days)
    assert order == ["b", "a"]
    assert got_days == ["a1", "a2", "b1", "b2"]


async def test_move_days_must_be_a_boolean(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _, stays, _days, v = await _seed(a, db_session, ["a", "b"])
    r = await push(
        a, change("stays", stays["b"], {"position": 0, "move_days": "yes"}, v[stays["b"]])
    )
    assert [(x["status"], x["code"]) for x in r.json()["results"]] == [("rejected", "invalid")]
