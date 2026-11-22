"""Sync API test helpers: change builders, push/pull, seeds and the two-user trip."""

import uuid
from typing import Any

from sqlalchemy import select, text

from rumbo.auth.models import User

NO_TYPES: Any = None


def _id() -> str:
    return str(uuid.uuid4())


def change(table: str, id: str, data: dict | None = None, base: int | None = None, **extra) -> dict:  # type: ignore[no-untyped-def,type-arg]
    return {"table": table, "id": id, "base_version": base, "data": data or {}, **extra}


def trip_change(id: str, base: int | None = None, **data) -> dict:  # type: ignore[no-untyped-def,type-arg]
    return change("trips", id, {"title": "Portugal", "travel_style": "road_trip", **data}, base)


def place_change(id: str, **data) -> dict:  # type: ignore[no-untyped-def,type-arg]
    body = {
        "name": "Cabo da Roca",
        "longitude": -9.5,
        "latitude": 38.78,
        "country_code": "PT",
        "timezone": "Europe/Lisbon",
        **data,
    }
    return change("places", id, body)


async def push(actor, *changes: dict):  # type: ignore[no-untyped-def,type-arg]
    return await actor.post("/api/sync", {"changes": list(changes)})


async def pull(actor, since: str | None = None, **params):  # type: ignore[no-untyped-def]
    query = {k: v for k, v in {"since": since, **params}.items() if v is not None}
    r = await actor.client.get("/api/sync", params=query)
    assert r.status_code == 200, r.text
    return r.json()


async def txn_since(db_session) -> str:  # type: ignore[no-untyped-def]
    """A deterministic `since` for pulling rows written through the API in this test.

    `db_session` is one transaction, so every row the API writes has updated_at = the test's
    start `now()`, while a pull cursor is the later live clock. `pull(since=<earlier cursor>)`
    therefore misses those rows once setup takes longer than the 2 s overlap (slow CI host).
    Use this (the transaction's `now()`, inside the overlap of every such row) instead of an
    earlier pull's cursor whenever the rows you expect were not given an explicit later
    `updated_at`."""
    now = await db_session.scalar(text("SELECT now()"))
    return str(now.isoformat())


def ids(rows: list[dict]) -> set[str]:  # type: ignore[type-arg]
    return {r["id"] for r in rows}


async def seed(actor):  # type: ignore[no-untyped-def]
    """Trip + place + day + two stops, all with client ids, in one push."""
    t, p, d, s1, s2 = (_id() for _ in range(5))
    r = await push(
        actor,
        trip_change(t),
        place_change(p),
        change("days", d, {"trip_id": t, "title": "Day 1"}),
        change("stops", s1, {"day_id": d, "place_id": p, "kind": "sight", "position": 0}),
        change("stops", s2, {"day_id": d, "place_id": p, "kind": "food", "position": 1}),
    )
    assert r.status_code == 200, r.text
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 5, r.text
    return {"trip": t, "place": p, "day": d, "s1": s1, "s2": s2}


async def invite(owner, trip: str, email: str, role: str):  # type: ignore[no-untyped-def]
    r = await owner.invite(trip, email, role)
    assert r.status_code == 201, r.text


async def _two_user_trip(make_actor, db_session):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await make_actor("c@example.com")
    t = _id()
    assert (await push(a, trip_change(t))).status_code == 200
    await invite(a, t, "b@example.com", "editor")
    await invite(a, t, "c@example.com", "viewer")
    uid = {}
    for k in "abc":
        uid[k] = str(
            await db_session.scalar(select(User.id).where(User.email == f"{k}@example.com"))
        )
    return a, b, t, uid
