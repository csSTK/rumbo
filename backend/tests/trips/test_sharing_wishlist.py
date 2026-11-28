import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import select

from rumbo.integrations.routing import get_router
from rumbo.trips.models import Day, Place, Stop, TripMember
from rumbo.wishlist.models import WishlistItem
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _place, _stop, _trip
from tests.trips.test_sharing import _anon, _keys, _share


def _item(trip: str, place: Place | str, position: int, **kw) -> WishlistItem:  # type: ignore[no-untyped-def]
    place_id = place.id if isinstance(place, Place) else uuid.UUID(place)
    return WishlistItem(trip_id=uuid.UUID(trip), place_id=place_id, position=position, **kw)


async def _setup(make_actor, db_session):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    _use(owner, FakeRouter())
    t = await _trip(owner, start_date="2027-05-01", end_date="2027-05-02")
    mine = Place(name="My spot", location=(-9.1, 38.7), country_code="PT", timezone="Europe/Lisbon")
    cached = Place(
        name="Cached",
        location=(-8.6, 41.1),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref="osm:node:77",
    )
    db_session.add_all([mine, cached])
    await db_session.commit()
    owner_id = uuid.UUID((await owner.get("/api/auth/me")).json()["id"])
    db_session.add_all(
        [
            _item(t, cached, 0, note="second?", category="food", added_by_user_id=owner_id),
            _item(t, mine, 1, note="first", added_by_user_id=owner_id),
        ]
    )
    await db_session.commit()
    return owner, t, mine, cached, owner_id


async def _copy(make_actor, owner, token, email="copier@example.com", start="2028-01-10"):  # type: ignore[no-untyped-def]
    copier = await make_actor(email)
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": start})
    assert r.status_code == 201, r.text
    uid = uuid.UUID((await copier.get("/api/auth/me")).json()["id"])
    return uuid.UUID(r.json()["id"]), uid


async def _items(db_session, trip: uuid.UUID) -> list[WishlistItem]:  # type: ignore[no-untyped-def]
    return list(
        await db_session.scalars(
            select(WishlistItem)
            .where(WishlistItem.trip_id == trip, WishlistItem.deleted_at.is_(None))
            .order_by(WishlistItem.position)
        )
    )


async def test_copy_with_flag_copies_live_items_in_order(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, mine, cached, owner_id = await _setup(make_actor, db_session)
    r = await owner.post(f"/api/trips/{t}/share-link", {"include_wishlist": True})
    assert r.status_code == 201 and r.json()["include_wishlist"] is True
    new_trip, copier_id = await _copy(make_actor, owner, r.json()["token"])
    items = await _items(db_session, new_trip)
    assert [(i.note, i.category, i.position) for i in items] == [
        ("second?", "food", 0),
        ("first", None, 1),
    ]
    assert all(i.added_by_user_id == copier_id != owner_id for i in items)
    src_ids = set(
        await db_session.scalars(
            select(WishlistItem.id).where(WishlistItem.trip_id == uuid.UUID(t))
        )
    )
    assert not src_ids & {i.id for i in items}
    assert items[0].place_id == cached.id  # cache place reused
    assert items[1].place_id != mine.id  # user place cloned
    clone = await db_session.get(Place, items[1].place_id)
    assert clone is not None and clone.name == "My spot" and clone.external_ref is None
    # the source list is untouched
    assert len(await _items(db_session, uuid.UUID(t))) == 2


async def test_copy_without_flag_copies_no_wishlist(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    new_trip, _ = await _copy(make_actor, owner, token)
    assert await _items(db_session, new_trip) == []


async def test_copy_skips_deleted_items_and_deleted_places(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, mine, cached, owner_id = await _setup(make_actor, db_session)
    gone_place = Place(
        name="Gone", location=(-9.0, 38.0), country_code="PT", timezone="Europe/Lisbon"
    )
    db_session.add(gone_place)
    await db_session.commit()
    db_session.add_all(
        [
            _item(t, cached, 2, note="soft deleted", deleted_at=datetime.now(UTC)),
            _item(t, gone_place, 3, note="dead place"),
        ]
    )
    await db_session.commit()
    gone_place.deleted_at = datetime.now(UTC)
    await db_session.commit()
    r = await owner.post(f"/api/trips/{t}/share-link", {"include_wishlist": True})
    new_trip, _ = await _copy(make_actor, owner, r.json()["token"])
    assert [i.note for i in await _items(db_session, new_trip)] == ["second?", "first"]


async def test_place_used_by_stop_and_wishlist_is_cloned_once(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, mine, cached, owner_id = await _setup(make_actor, db_session)
    d = await _day(owner, t)
    await _stop(owner, t, d["id"], str(mine.id))
    r = await owner.post(f"/api/trips/{t}/share-link", {"include_wishlist": True})
    new_trip, _ = await _copy(make_actor, owner, r.json()["token"])
    stop_place = await db_session.scalar(
        select(Stop.place_id)
        .join(Day, Day.id == Stop.day_id)
        .where(Day.trip_id == new_trip, Stop.deleted_at.is_(None))
    )
    items = await _items(db_session, new_trip)
    assert stop_place != mine.id
    assert items[1].place_id == stop_place


async def test_toggle_off_stops_copying_and_on_starts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_wishlist": True})
    assert r.status_code == 200 and r.json()["include_wishlist"] is True
    first, _ = await _copy(make_actor, owner, token, start="2028-01-10")
    assert len(await _items(db_session, first)) == 2
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_wishlist": False})
    assert r.json()["include_wishlist"] is False
    second, _ = await _copy(make_actor, owner, token, "copier2@example.com", "2028-02-10")
    assert await _items(db_session, second) == []


async def test_patch_options_keep_token_and_each_other(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_wishlist": True})
    assert r.json()["include_origin"] is False and "token" not in r.json()
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": True})
    assert r.status_code == 200
    assert r.json()["include_origin"] is True and r.json()["include_wishlist"] is True
    r = await owner.patch(
        f"/api/trips/{t}/share-link", {"include_origin": False, "include_wishlist": False}
    )
    assert r.json()["include_origin"] is False and r.json()["include_wishlist"] is False
    assert (await _anon(owner).get(f"/api/shared/{token}")).status_code == 200


@pytest.mark.parametrize("body", [{}, {"include_wishlist": None, "include_origin": None}])
async def test_patch_with_neither_field_is_422(make_actor, db_session, body) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    await _share(owner, t)
    assert (await owner.patch(f"/api/trips/{t}/share-link", body)).status_code == 422


async def test_wishlist_toggle_is_owner_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    await _share(owner, t)
    editor = await make_actor("editor@example.com")
    viewer = await make_actor("viewer@example.com")
    stranger = await make_actor("stranger@example.com")
    for actor, role in ((editor, "editor"), (viewer, "viewer")):
        uid = (await actor.get("/api/auth/me")).json()["id"]
        db_session.add(TripMember(trip_id=uuid.UUID(t), user_id=uuid.UUID(uid), role=role))
    await db_session.commit()
    body = {"include_wishlist": True}
    assert (await editor.patch(f"/api/trips/{t}/share-link", body)).status_code == 403
    assert (await viewer.patch(f"/api/trips/{t}/share-link", body)).status_code == 403
    assert (await stranger.patch(f"/api/trips/{t}/share-link", body)).status_code == 404
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_wishlist"] is False


async def test_status_defaults_false_and_reflects_flag(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_wishlist"] is False
    await _share(owner, t)
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_wishlist"] is False
    await owner.post(f"/api/trips/{t}/share-link", {"include_wishlist": True})
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_wishlist"] is True
    await owner.delete(f"/api/trips/{t}/share-link")
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_wishlist"] is False


async def test_public_view_never_contains_wishlist(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    plain = await _share(owner, t)
    before = _keys((await _anon(owner).get(f"/api/shared/{plain}")).json())
    token = (await owner.post(f"/api/trips/{t}/share-link", {"include_wishlist": True})).json()[
        "token"
    ]
    r = await _anon(owner).get(f"/api/shared/{token}")
    assert _keys(r.json()) == before
    assert "My spot" not in r.text and "Cached" not in r.text and "wishlist" not in r.text


async def test_revoked_and_invalid_tokens_cannot_copy_wishlist(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, mine, cached, owner_id = await _setup(make_actor, db_session)
    token = (await owner.post(f"/api/trips/{t}/share-link", {"include_wishlist": True})).json()[
        "token"
    ]
    await owner.delete(f"/api/trips/{t}/share-link")
    # A second trip with its own wishlist and an active link that includes it.
    t2 = await _trip(owner, start_date="2027-06-01", end_date="2027-06-02")
    other_place = await _place(db_session, "Elsewhere")
    db_session.add(_item(t2, other_place, 0, note="other trip", added_by_user_id=owner_id))
    await db_session.commit()
    token2 = (await owner.post(f"/api/trips/{t2}/share-link", {"include_wishlist": True})).json()[
        "token"
    ]

    copier = await make_actor("copier@example.com")
    _use(copier, FakeRouter())
    copier_id = uuid.UUID((await copier.get("/api/auth/me")).json()["id"])

    async def copier_trips() -> int:
        rows = await db_session.scalars(
            select(TripMember.trip_id).where(TripMember.user_id == copier_id)
        )
        return len(list(rows))

    for tok in (token, "nope", "x" * 43):
        r = await copier.post(f"/api/shared/{tok}/copy", {"start_date": "2028-01-10"})
        assert r.status_code == 404
    assert await copier_trips() == 0
    added = await db_session.scalars(
        select(WishlistItem).where(WishlistItem.added_by_user_id == copier_id)
    )
    assert list(added) == []

    # The second trip's token copies only the second trip's wishlist.
    r = await copier.post(f"/api/shared/{token2}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    items = await _items(db_session, uuid.UUID(r.json()["id"]))
    assert [i.note for i in items] == ["other trip"]
    assert await copier_trips() == 1
