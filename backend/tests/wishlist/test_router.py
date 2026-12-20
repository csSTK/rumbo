"""Wishlist REST API: roles, validation, positions, versions, place rules."""

import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place
from rumbo.wishlist.models import WishlistItem
from tests.helpers.trips import _trip


async def _cached(db: AsyncSession, name: str = "Lisboa") -> str:
    place = Place(
        name=name,
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db.add(place)
    await db.commit()
    return str(place.id)


async def _private(db: AsyncSession, name: str = "Secret") -> Place:
    place = Place(name=name, location=(1.0, 2.0), country_code="PT", timezone="Europe/Lisbon")
    db.add(place)
    await db.commit()
    return place


async def _add(actor, trip: str, place: str, **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/wishlist", {"place_id": place, **body})
    assert r.status_code == 201, r.text
    return r.json()


async def _list(actor, trip: str) -> list[dict]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}/wishlist")
    assert r.status_code == 200, r.text
    return r.json()


async def test_requires_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await _trip(a)
    a.client.cookies.clear()
    assert (await a.get(f"/api/trips/{trip}/wishlist")).status_code == 401
    assert (await a.post(f"/api/trips/{trip}/wishlist", {})).status_code == 401


async def test_rejects_access_to_foreign_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    place = await _cached(db_session)
    item = await _add(owner, trip, place)
    other = await make_actor("other@example.com")
    base = f"/api/trips/{trip}/wishlist"
    assert (await other.get(base)).status_code == 404
    assert (await other.post(base, {"place_id": place})).status_code == 404
    assert (await other.patch(f"{base}/{item['id']}", {"note": "x"})).status_code == 404
    assert (await other.delete(f"{base}/{item['id']}")).status_code == 404
    assert len(await _list(owner, trip)) == 1


async def test_viewer_can_list(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    await _add(owner, trip, await _cached(db_session))
    viewer = await make_actor("viewer@example.com")
    assert (await owner.invite(trip, "viewer@example.com", "viewer")).status_code == 201
    assert len(await _list(viewer, trip)) == 1


async def test_viewer_cannot_create_update_or_delete(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    place = await _cached(db_session)
    item = await _add(owner, trip, place)
    viewer = await make_actor("viewer@example.com")
    await owner.invite(trip, "viewer@example.com", "viewer")
    base = f"/api/trips/{trip}/wishlist"
    assert (await viewer.post(base, {"place_id": place})).status_code == 403
    assert (await viewer.patch(f"{base}/{item['id']}", {"note": "x"})).status_code == 403
    assert (await viewer.delete(f"{base}/{item['id']}")).status_code == 403
    assert (await _list(owner, trip))[0]["note"] is None


async def test_editor_can_write(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    editor = await make_actor("editor@example.com")
    await owner.invite(trip, "editor@example.com", "editor")
    item = await _add(editor, trip, await _cached(db_session))
    assert item["added_by_user_id"] is not None


async def test_create_returns_place_summary_and_defaults(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    place = await _cached(db_session, "Belém")
    item = await _add(owner, trip, place, note="  Pastéis  ", category=" food ")
    assert item["place"]["name"] == "Belém"
    assert item["place"]["latitude"] == pytest.approx(38.72)
    assert item["place"]["longitude"] == pytest.approx(-9.14)
    assert item["note"] == "Pastéis" and item["category"] == "food"
    assert item["position"] == 0 and item["version"] == 1


async def test_client_id_is_used_and_duplicate_conflicts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    place = await _cached(db_session)
    cid = str(uuid.uuid4())
    assert (await _add(owner, trip, place, id=cid))["id"] == cid
    r = await owner.post(f"/api/trips/{trip}/wishlist", {"id": cid, "place_id": place})
    assert r.status_code == 409


async def test_empty_note_and_category_become_null(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    item = await _add(owner, trip, await _cached(db_session), note="  ", category="")
    assert item["note"] is None and item["category"] is None


@pytest.mark.parametrize(
    "body",
    [
        {"note": "x" * 2001},
        {"category": "x" * 51},
        {"position": -1},
        {"position": 100_001},
        {"surprise": 1},
    ],
)
async def test_create_rejects_invalid_fields(make_actor, db_session, body) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    r = await owner.post(
        f"/api/trips/{trip}/wishlist", {"place_id": await _cached(db_session), **body}
    )
    assert r.status_code == 422


async def test_update_changes_only_sent_fields_and_bumps_version(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    item = await _add(owner, trip, await _cached(db_session), note="a", category="food")
    base = f"/api/trips/{trip}/wishlist/{item['id']}"
    r = await owner.patch(base, {"note": "b"})
    assert r.status_code == 200, r.text
    assert r.json()["note"] == "b" and r.json()["category"] == "food"
    assert r.json()["version"] == item["version"] + 1
    r = await owner.patch(base, {"category": None})
    assert r.json()["category"] is None and r.json()["note"] == "b"
    r = await owner.patch(base, {"place_id": str(uuid.uuid4())})
    assert r.status_code == 422  # extra fields forbidden


async def test_update_unknown_item_is_404(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    r = await owner.patch(f"/api/trips/{trip}/wishlist/{uuid.uuid4()}", {"note": "x"})
    assert r.status_code == 404


async def test_item_of_another_trip_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    a, b = await _trip(owner), await _trip(owner)
    item = await _add(owner, a, await _cached(db_session))
    assert (
        await owner.patch(f"/api/trips/{b}/wishlist/{item['id']}", {"note": "x"})
    ).status_code == 404
    assert (await owner.delete(f"/api/trips/{b}/wishlist/{item['id']}")).status_code == 404


async def test_append_and_insert_keep_positions_unique(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    ids = [(await _add(owner, trip, await _cached(db_session, f"P{i}")))["id"] for i in range(3)]
    first = await _add(owner, trip, await _cached(db_session, "First"), position=0)
    items = await _list(owner, trip)
    assert [i["id"] for i in items] == [first["id"], *ids]
    assert [i["position"] for i in items] == [0, 1, 2, 3]
    clamped = await _add(owner, trip, await _cached(db_session, "Last"), position=99)
    assert clamped["position"] == 4


async def test_reorder_moves_and_shifts_others(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    ids = [(await _add(owner, trip, await _cached(db_session, f"P{i}")))["id"] for i in range(4)]
    r = await owner.patch(f"/api/trips/{trip}/wishlist/{ids[3]}", {"position": 1})
    assert r.status_code == 200 and r.json()["position"] == 1
    items = await _list(owner, trip)
    assert [i["id"] for i in items] == [ids[0], ids[3], ids[1], ids[2]]
    assert [i["position"] for i in items] == [0, 1, 2, 3]
    await owner.patch(f"/api/trips/{trip}/wishlist/{ids[0]}", {"position": 3})
    assert [i["id"] for i in await _list(owner, trip)] == [ids[3], ids[1], ids[2], ids[0]]


async def test_delete_soft_deletes_and_closes_the_gap(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _trip(owner)
    ids = [(await _add(owner, trip, await _cached(db_session, f"P{i}")))["id"] for i in range(3)]
    r = await owner.delete(f"/api/trips/{trip}/wishlist/{ids[0]}")
    assert r.status_code == 204
    items = await _list(owner, trip)
    assert [(i["id"], i["position"]) for i in items] == [(ids[1], 0), (ids[2], 1)]
    row = await db_session.get(WishlistItem, uuid.UUID(ids[0]), populate_existing=True)
    assert row is not None and row.deleted_at is not None
    assert (await owner.delete(f"/api/trips/{trip}/wishlist/{ids[0]}")).status_code == 204
    assert (
        await owner.patch(f"/api/trips/{trip}/wishlist/{ids[0]}", {"note": "x"})
    ).status_code == 404
    # the freed position can be taken again
    again = await _add(owner, trip, await _cached(db_session, "New"))
    assert again["position"] == 2


async def test_rejects_foreign_private_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    ta, tb = await _trip(a), await _trip(b)
    secret = await _private(db_session)
    db_session.add(WishlistItem(trip_id=uuid.UUID(ta), place_id=secret.id, position=0))
    await db_session.commit()
    r = await b.post(f"/api/trips/{tb}/wishlist", {"place_id": str(secret.id)})
    assert r.status_code == 422
    assert await _list(b, tb) == []


async def test_rejects_unreferenced_private_and_unknown_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    loose = await _private(db_session, "Loose")
    for pid in (str(loose.id), str(uuid.uuid4())):
        r = await a.post(f"/api/trips/{t}/wishlist", {"place_id": pid})
        assert r.status_code == 422


async def test_rejects_deleted_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await db_session.get(Place, uuid.UUID(await _cached(db_session)))
    assert place is not None
    place.deleted_at = datetime.now(UTC)
    await db_session.commit()
    r = await a.post(f"/api/trips/{t}/wishlist", {"place_id": str(place.id)})
    assert r.status_code == 422


async def test_create_and_update_clean_the_note(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await _trip(a)
    place = await _cached(db_session)
    item = await _add(a, trip, place, note="gone\u202e\u200b, kept\u200d\nline 2")
    assert item["note"] == "gone, kept\u200d\nline 2"
    r = await a.patch(f"/api/trips/{trip}/wishlist/{item['id']}", {"note": "\u202eover\u200b"})
    assert r.status_code == 200, r.text
    assert r.json()["note"] == "over"
    r = await a.patch(f"/api/trips/{trip}/wishlist/{item['id']}", {"note": "\u202e\u200b"})
    assert r.json()["note"] is None


async def test_category_is_cleaned_and_keys_pass_through(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await _trip(a)
    place = await _cached(db_session)
    item = await _add(a, trip, place, category="vi\u202eew\u200b\u200d")
    assert item["category"] == "view\u200d"
    r = await a.patch(f"/api/trips/{trip}/wishlist/{item['id']}", {"category": "food_and-drink"})
    assert r.json()["category"] == "food_and-drink"
    r = await a.patch(f"/api/trips/{trip}/wishlist/{item['id']}", {"category": "\u202e\u200b"})
    assert r.json()["category"] is None
    long = await _add(a, trip, place, category="a\u200b" * 50)
    assert long["category"] == "a" * 50
