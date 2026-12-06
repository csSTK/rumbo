"""A sync create of an id that exists only outside the caller's visible trips is rejected like any
invalid id: no `id_taken`, no row, so POST /api/sync is no id-existence oracle (rumbo-j9p.33).
Same-trip retries stay idempotent."""

import pytest
from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.sync.tables import TABLES
from tests.helpers.budget import OfflineSource
from tests.helpers.sync import _id, change, invite, place_change, pull, push, seed, trip_change

INVALID = {"status": "rejected", "code": "invalid", "message": "Invalid id"}

# Tables a client cannot create ids in, or whose ids everyone may see by design. Every other table
# in the sync registry needs a foreign-create case below (checked by a test).
EXCLUDED = {
    "places": "shared cache: every user sees every place, so id_taken is the intended answer",
    "route_legs": "server-owned, clients cannot create",
    "transport_status": "server-owned, clients cannot create",
}


@pytest.fixture(autouse=True)
def _offline_fx(monkeypatch):  # type: ignore[no-untyped-def]
    # The expense/settlement setup pushes go through the sync handlers, which read the FX source.
    monkeypatch.setattr("rumbo.sync.tables.get_rate_source", OfflineSource)


def _foreign_create(table: str, id: str, ctx: dict) -> dict:  # type: ignore[type-arg]
    data = {
        "trips": {"title": "Mine", "travel_style": "road_trip"},
        "days": {"trip_id": ctx["mine"]},
        "stops": {"day_id": ctx["my_day"], "place_id": ctx["place"], "kind": "sight"},
        "stays": {"trip_id": ctx["mine"], "place_id": ctx["place"], "nights": 1},
        "bookings": {"trip_id": ctx["mine"], "type": "train"},
        "lodgings": {"trip_id": ctx["mine"], "place_id": ctx["place"]},
        "expenses": {
            "trip_id": ctx["mine"],
            "category": "food",
            "amount_minor": 1000,
            "currency": "EUR",
            "spent_on": "2027-05-01",
        },
        # The body is never validated for a foreign id: the id check rejects it first.
        "settlements": {
            "trip_id": ctx["mine"],
            "from_user_id": ctx["other"],
            "to_user_id": ctx["other"],
            "amount_minor": 500,
            "settled_on": "2027-05-02",
        },
        "checklist_items": {"trip_id": ctx["mine"], "title": "Passport"},
        "wishlist_items": {"trip_id": ctx["mine"], "place_id": ctx["place"]},
        "journal_entries": {"day_id": ctx["my_day"], "text": "Hello"},
        "private_notes": {"trip_id": ctx["mine"], "text": "Mine"},
        "day_absences": {
            "trip_id": ctx["mine"],
            "day_id": ctx["my_day"],
            "user_id": ctx["other"],
        },
    }[table]
    return change(table, id, data)


async def _setup(make_actor, db_session):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    other = await make_actor("other@example.com")
    await make_actor("buddy@example.com")
    s = await seed(owner)
    # A settlement needs two trip members, so the owner's trip gets a second editor.
    await invite(owner, s["trip"], "buddy@example.com", "editor")
    uid = {
        k: str(await db_session.scalar(select(User.id).where(User.email == f"{k}@example.com")))
        for k in ("owner", "buddy", "other")
    }
    stay, booking, lodging = _id(), _id(), _id()
    expense, settlement = _id(), _id()
    item, wish, journal, note, absence = (_id() for _ in range(5))
    r = await push(
        owner,
        change("stays", stay, {"trip_id": s["trip"], "place_id": s["place"], "nights": 1}),
        change("lodgings", lodging, {"trip_id": s["trip"], "place_id": s["place"]}),
        change("bookings", booking, {"trip_id": s["trip"], "type": "train"}),
        change(
            "expenses",
            expense,
            {
                "trip_id": s["trip"],
                "paid_by_user_id": uid["owner"],
                "category": "food",
                "amount_minor": 1000,
                "currency": "EUR",
                "spent_on": "2027-05-01",
                "split_method": "equal",
                "shares": [{"user_id": uid["owner"]}, {"user_id": uid["buddy"]}],
            },
        ),
        change(
            "settlements",
            settlement,
            {
                "trip_id": s["trip"],
                "from_user_id": uid["buddy"],
                "to_user_id": uid["owner"],
                "amount_minor": 500,
                "settled_on": "2027-05-02",
            },
        ),
        change("checklist_items", item, {"trip_id": s["trip"], "title": "Passport"}),
        change("wishlist_items", wish, {"trip_id": s["trip"], "place_id": s["place"]}),
        change("journal_entries", journal, {"day_id": s["day"], "text": "Day one"}),
        change("private_notes", note, {"trip_id": s["trip"], "text": "Secret"}),
        change(
            "day_absences",
            absence,
            {"trip_id": s["trip"], "day_id": s["day"], "user_id": uid["buddy"]},
        ),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 10, r.text
    mine, my_place = _id(), _id()
    my_day = _id()
    r = await push(
        other,
        trip_change(mine),
        place_change(my_place),
        change("days", my_day, {"trip_id": mine}),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 3, r.text
    ctx = {"mine": mine, "my_day": my_day, "place": my_place, "other": uid["other"]}
    foreign = {
        "trips": s["trip"],
        "days": s["day"],
        "stops": s["s1"],
        "stays": stay,
        "bookings": booking,
        "lodgings": lodging,
        "expenses": expense,
        "settlements": settlement,
        "checklist_items": item,
        "wishlist_items": wish,
        "journal_entries": journal,
        "private_notes": note,
        "day_absences": absence,
    }
    return owner, other, ctx, foreign


@pytest.mark.parametrize("table", sorted(set(TABLES) - set(EXCLUDED)))
async def test_foreign_id_create_is_the_invalid_rejection(make_actor, db_session, table) -> None:  # type: ignore[no-untyped-def]
    _, other, ctx, foreign = await _setup(make_actor, db_session)
    r = await push(other, _foreign_create(table, foreign[table], ctx))
    res = r.json()["results"][0]
    assert {k: res[k] for k in INVALID} == INVALID, res
    assert res.get("row") is None
    # nothing leaked into the caller's view
    assert foreign[table] not in {x["id"] for x in (await pull(other))[table]}


async def test_foreign_id_rejection_matches_an_invalid_id_response(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    """The oracle is closed: a foreign days id gets the exact invalid-id result (no `id_taken`,
    no row), the same body the in-batch race loser gets for a table that is not shared."""
    _, other, ctx, foreign = await _setup(make_actor, db_session)
    res = (await push(other, _foreign_create("days", foreign["days"], ctx))).json()["results"][0]
    assert res == {
        "table": "days",
        "id": foreign["days"],
        "status": "rejected",
        "row": None,
        "code": "invalid",
        "message": "Invalid id",
    }, res


async def test_same_trip_retry_stays_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, _, ctx, foreign = await _setup(make_actor, db_session)
    t = _id()
    first = (await push(owner, trip_change(t))).json()["results"][0]
    retry = (await push(owner, trip_change(t))).json()["results"][0]
    assert first["status"] == "applied" and retry["status"] == "applied", retry
    assert retry["row"]["version"] == first["row"]["version"]


async def test_every_synced_table_is_covered_or_excluded_with_a_reason(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """A new synced table must get a foreign-create case here (or a named exclusion), so a table
    that leaks id existence cannot slip in unchecked."""
    _, _, ctx, foreign = await _setup(make_actor, db_session)
    testable = set(TABLES) - set(EXCLUDED)
    assert set(EXCLUDED) <= set(TABLES), "stale exclusion"
    assert testable == set(foreign), f"no foreign row for {testable ^ set(foreign)}"
    for table in testable:
        assert _foreign_create(table, foreign[table], ctx)["table"] == table
    for table in EXCLUDED:
        assert TABLES[table].shared or TABLES[table].create is None, table
