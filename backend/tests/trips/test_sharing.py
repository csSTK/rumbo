import json
import uuid
from datetime import UTC, datetime

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from rumbo.bookings.models import Booking
from rumbo.common.auth import hash_token
from rumbo.common.ratelimit import RateLimiter
from rumbo.integrations.routing import get_router
from rumbo.trips.models import (
    Day,
    Lodging,
    Place,
    RouteLeg,
    Stay,
    Stop,
    Trip,
    TripMember,
    TripShareLink,
)
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _days, _place, _stop, _trip


def _anon(actor) -> AsyncClient:  # type: ignore[no-untyped-def]
    """A client without cookies against the same app."""
    return AsyncClient(
        transport=ASGITransport(app=actor.app, client=("198.51.100.7", 1)),
        base_url="https://app.test",
    )


async def _share(actor, trip: str) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/share-link")
    assert r.status_code == 201, r.text
    return r.json()["token"]


async def _setup(make_actor, db_session):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    _use(owner, FakeRouter())
    t = await _trip(
        owner,
        start_date="2027-05-01",
        end_date="2027-05-03",
        vehicle_profile="car",
        daily_budget_minor=5000,
        daily_budget_currency="EUR",
    )
    p1 = await _place(db_session, "Lisbon")
    p2 = await _place(db_session, "Porto")
    d1 = await _day(owner, t, title="Day one", notes="secret note")
    d2 = await _day(owner, t, title="Day two")
    s1 = await _stop(owner, t, d1["id"], p1, kind="sight", notes="private stop note")
    s2 = await _stop(owner, t, d1["id"], p2, kind="food", planned_arrival="12:00:00")
    s3 = await _stop(owner, t, d2["id"], p1, kind="sleep")
    return owner, t, [d1, d2], [s1, s2, s3]


async def test_owner_creates_link_and_token_is_stored_hashed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    assert len(token) >= 32
    rows = list(await db_session.scalars(select(TripShareLink)))
    assert len(rows) == 1
    assert rows[0].token_hash == hash_token(token) and token not in rows[0].token_hash
    assert rows[0].revoked_at is None and rows[0].trip_id == uuid.UUID(t)


async def test_creating_again_revokes_the_old_link(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    old = await _share(owner, t)
    new = await _share(owner, t)
    assert old != new
    anon = _anon(owner)
    assert (await anon.get(f"/api/shared/{old}")).status_code == 404
    assert (await anon.get(f"/api/shared/{new}")).status_code == 200
    active = list(
        await db_session.scalars(select(TripShareLink).where(TripShareLink.revoked_at.is_(None)))
    )
    assert len(active) == 1


async def test_only_owner_creates_and_revokes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    editor = await make_actor("editor@example.com")
    viewer = await make_actor("viewer@example.com")
    stranger = await make_actor("stranger@example.com")
    for actor, role in ((editor, "editor"), (viewer, "viewer")):
        user_id = (await actor.get("/api/auth/me")).json()["id"]
        db_session.add(TripMember(trip_id=uuid.UUID(t), user_id=uuid.UUID(user_id), role=role))
    await db_session.commit()
    token = await _share(owner, t)
    for actor, code in ((editor, 403), (viewer, 403), (stranger, 404)):
        assert (await actor.post(f"/api/trips/{t}/share-link")).status_code == code
        assert (await actor.delete(f"/api/trips/{t}/share-link")).status_code == code
    # Still active after the failed attempts.
    assert (await _anon(owner).get(f"/api/shared/{token}")).status_code == 200


async def test_create_and_revoke_need_sign_in(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    anon = _anon(owner)
    assert (await anon.post(f"/api/trips/{t}/share-link")).status_code == 401
    assert (await anon.delete(f"/api/trips/{t}/share-link")).status_code == 401


async def test_revoke_makes_token_404_and_is_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    anon = _anon(owner)
    assert (await anon.get(f"/api/shared/{token}")).status_code == 200
    assert (await owner.delete(f"/api/trips/{t}/share-link")).status_code == 204
    assert (await owner.delete(f"/api/trips/{t}/share-link")).status_code == 204
    revoked = await anon.get(f"/api/shared/{token}")
    unknown = await anon.get("/api/shared/not-a-real-token")
    assert revoked.status_code == unknown.status_code == 404
    assert revoked.json() == unknown.json()


async def test_deleted_trip_link_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    assert (await owner.delete(f"/api/trips/{t}")).status_code == 204
    assert (await _anon(owner).get(f"/api/shared/{token}")).status_code == 404


async def _add_lodging(  # type: ignore[no-untyped-def]
    db_session,
    trip: str,
    days: list[dict],
    name: str,
    *,
    notes=None,
    booking_id=None,
    deleted=False,
) -> Lodging:
    place_id = uuid.UUID(await _place(db_session, name))
    lodging = Lodging(
        trip_id=uuid.UUID(trip),
        place_id=place_id,
        notes=notes,
        booking_id=booking_id,
        deleted_at=datetime.now(UTC) if deleted else None,
    )
    db_session.add(lodging)
    await db_session.flush()
    for day in days:
        row = await db_session.get(Day, uuid.UUID(day["id"]))
        assert row is not None
        row.lodging_id = lodging.id
    await db_session.commit()
    return lodging


def _keys(value, path=""):  # type: ignore[no-untyped-def]
    """Every key path of a JSON value; list items are written as `[]`."""
    out: set[str] = set()
    if isinstance(value, dict):
        for k, v in value.items():
            out.add(f"{path}.{k}" if path else k)
            out |= _keys(v, f"{path}.{k}" if path else k)
    elif isinstance(value, list):
        for item in value:
            out |= _keys(item, f"{path}[]")
    return out


async def test_public_view_stays_and_days_carry_only_allowlisted_keys(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    owner, t, days, _ = await _setup(make_actor, db_session)
    place = uuid.UUID(await _place(db_session, "Lisbon stay"))
    stay = Stay(
        trip_id=uuid.UUID(t), place_id=place, position=0, nights=2, notes="secret stay note"
    )
    gone = Stay(
        trip_id=uuid.UUID(t),
        place_id=place,
        position=1,
        nights=1,
        deleted_at=datetime.now(UTC),
    )
    db_session.add_all([stay, gone])
    await db_session.flush()
    first = await db_session.get(Day, uuid.UUID(days[0]["id"]))
    assert first is not None
    first.stay_id = stay.id
    first.notes = "secret day note"
    await db_session.commit()
    token = await _share(owner, t)
    r = await _anon(owner).get(f"/api/shared/{token}")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["stays"][0]["nights"] == 2 and body["stays"][0]["place"]["name"] == "Lisbon stay"
    assert set(body["stays"][0]) == {"position", "nights", "place"}
    assert set(body["stays"][0]["place"]) == {"name", "longitude", "latitude"}
    assert len(body["stays"]) == 1  # the deleted stay is gone
    assert set(body["days"][0]) == {
        "position",
        "date",
        "stay_position",
        "title",
        "lodging",
        "stops",
    }
    assert body["days"][0]["date"] == "2027-05-01"
    assert body["days"][1]["date"] == "2027-05-02"
    assert body["days"][0]["stay_position"] == 0
    assert body["days"][1]["stay_position"] is None
    assert "secret stay note" not in r.text and "secret day note" not in r.text


async def test_public_view_has_exactly_the_allowlisted_keys(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, days, stops = await _setup(make_actor, db_session)
    await _add_lodging(db_session, t, days[:1], "Hotel Sol", notes="room 12 code 9912")
    token = await _share(owner, t)
    r = await _anon(owner).get(f"/api/shared/{token}")
    assert r.status_code == 200, r.text
    assert "set-cookie" not in r.headers
    body = r.json()
    assert _keys(body) == {
        "trip",
        "trip.title",
        "trip.start_date",
        "trip.end_date",
        "trip.travel_style",
        "trip.destination",
        "trip.origin",
        "stays",
        "days",
        "days[].position",
        "days[].date",
        "days[].stay_position",
        "days[].title",
        "days[].lodging",
        "days[].lodging.name",
        "days[].lodging.longitude",
        "days[].lodging.latitude",
        "days[].stops",
        "days[].stops[].id",
        "days[].stops[].position",
        "days[].stops[].kind",
        "days[].stops[].planned_arrival",
        "days[].stops[].planned_departure",
        "days[].stops[].duration_minutes",
        "days[].stops[].place",
        "days[].stops[].place.name",
        "days[].stops[].place.longitude",
        "days[].stops[].place.latitude",
        "legs",
        "legs[].from_stop_id",
        "legs[].to_stop_id",
        "legs[].mode",
        "legs[].distance_m",
        "legs[].duration_s",
        "legs[].geometry",
        "origin_legs",
    }
    text = r.text
    for secret in (
        "secret note",
        "private stop note",
        "owner@example.com",
        "5000",
        "EUR",
        "9912",
    ):
        assert secret not in text


async def test_public_view_content_and_order(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, days, stops = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    body = (await _anon(owner).get(f"/api/shared/{token}")).json()
    assert body["trip"]["title"] == "Portugal"
    assert body["trip"]["start_date"] == "2027-05-01"
    assert [d["title"] for d in body["days"]] == ["Day one", "Day two"]
    assert [s["place"]["name"] for s in body["days"][0]["stops"]] == ["Lisbon", "Porto"]
    assert body["days"][0]["stops"][1]["planned_arrival"] == "12:00:00"
    assert len(body["legs"]) == 2 and body["legs"][0]["geometry"]


async def test_shared_endpoint_is_rate_limited_per_ip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    owner.app.state.share_limiter = RateLimiter(3, 60)
    anon = _anon(owner)
    responses = [await anon.get(f"/api/shared/{token}") for _ in range(5)]
    assert [r.status_code for r in responses] == [200, 200, 200, 429, 429]
    assert responses[3].headers["Retry-After"] == "60"
    # Unknown tokens count too, so tokens cannot be guessed at speed.
    other = AsyncClient(
        transport=ASGITransport(app=owner.app, client=("198.51.100.99", 1)),
        base_url="https://app.test",
    )
    assert (await other.get("/api/shared/nope")).status_code == 404


async def test_copy_needs_sign_in_and_csrf(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    anon = _anon(owner)
    r = await anon.post(f"/api/shared/{token}/copy", json={"start_date": "2028-01-10"})
    assert r.status_code == 401
    r = await owner.client.post(f"/api/shared/{token}/copy", json={"start_date": "2028-01-10"})
    assert r.status_code == 403  # no CSRF header


async def test_copy_clones_itinerary_for_caller_with_shifted_dates(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, days, stops = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    router = FakeRouter()
    copier.app.dependency_overrides[get_router] = lambda: router
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new = r.json()
    assert new["id"] != t and new["role"] == "owner"
    assert new["start_date"] == "2028-01-10" and new["end_date"] == "2028-01-12"
    assert new["title"] == "Portugal"
    assert new["daily_budget_minor"] is None  # budget is not shared

    copied = await _days(copier, new["id"])
    assert [d["title"] for d in copied] == ["Day one", "Day two"]
    assert [[s["place"]["name"] for s in d["stops"]] for d in copied] == [
        ["Lisbon", "Porto"],
        ["Lisbon"],
    ]
    assert [[s["kind"] for s in d["stops"]] for d in copied] == [["sight", "food"], ["sleep"]]
    assert copied[0]["stops"][1]["planned_arrival"] == "12:00:00"
    assert all(s["notes"] is None for d in copied for s in d["stops"])
    assert all(d["notes"] is None for d in copied)
    assert [s["position"] for s in copied[0]["stops"]] == [0, 1]
    # New rows, not the originals.
    assert {s["id"] for d in copied for s in d["stops"]}.isdisjoint({s["id"] for s in stops})
    # Legs recomputed after the commit.
    assert len(router.calls) == 2
    n_legs = len(
        list(
            await db_session.scalars(
                select(RouteLeg).where(
                    RouteLeg.trip_id == uuid.UUID(new["id"]), RouteLeg.deleted_at.is_(None)
                )
            )
        )
    )
    assert n_legs == 2
    # The caller owns it; the original is untouched.
    members = list(
        await db_session.scalars(
            select(TripMember).where(TripMember.trip_id == uuid.UUID(new["id"]))
        )
    )
    me = (await copier.get("/api/auth/me")).json()["id"]
    assert [(str(m.user_id), m.role) for m in members] == [(me, "owner")]
    assert len(await _days(owner, t)) == 2


async def test_copy_clones_stays_and_attaches_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, days, _ = await _setup(make_actor, db_session)
    p1 = uuid.UUID(await _place(db_session, "Lisbon stay"))
    p2 = uuid.UUID(await _place(db_session, "Porto stay"))
    a = Stay(trip_id=uuid.UUID(t), place_id=p1, position=0, nights=1, notes="near the river")
    b = Stay(trip_id=uuid.UUID(t), place_id=p2, position=1, nights=2)
    gone = Stay(
        trip_id=uuid.UUID(t), place_id=p2, position=2, nights=1, deleted_at=datetime.now(UTC)
    )
    db_session.add_all([a, b, gone])
    await db_session.flush()
    for day, stay in zip(days, [a, b], strict=True):
        row = await db_session.get(Day, uuid.UUID(day["id"]))
        assert row is not None
        row.stay_id = stay.id
    await db_session.commit()
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new_id = uuid.UUID(r.json()["id"])

    new_stays = list(
        await db_session.scalars(
            select(Stay)
            .where(Stay.trip_id == new_id, Stay.deleted_at.is_(None))
            .order_by(Stay.position)
        )
    )
    assert [(s.position, s.nights, s.notes) for s in new_stays] == [
        (0, 1, None),
        (1, 2, None),
    ]
    assert new_stays[0].id not in {a.id, b.id} and new_stays[1].id not in {a.id, b.id}
    names = [(await db_session.get(Place, s.place_id)).name for s in new_stays]  # type: ignore[union-attr]
    assert names == ["Lisbon stay", "Porto stay"]
    assert {s.place_id for s in new_stays}.isdisjoint({p1, p2})  # private places are cloned
    new_days = list(
        await db_session.scalars(
            select(Day)
            .where(Day.trip_id == new_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    )
    assert [d.stay_id for d in new_days] == [new_stays[0].id, new_stays[1].id]


async def test_copy_clones_user_places_reuses_cache(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    _use(owner, FakeRouter())
    t = await _trip(owner, start_date="2027-05-01", end_date="2027-05-02")
    mine = Place(
        name="My secret spot",
        location=(-9.1, 38.7),
        country_code="PT",
        timezone="Europe/Lisbon",
        category="camp",
        address="Rua Privada 1",
        opening_hours="24/7",
        price_hint_minor=900,
        price_hint_currency="EUR",
    )
    cached = Place(
        name="Cached",
        location=(-8.6, 41.1),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref="osm:node:1",
    )
    db_session.add_all([mine, cached])
    await db_session.commit()
    d1 = await _day(owner, t)
    await _stop(owner, t, d1["id"], str(mine.id))
    await _stop(owner, t, d1["id"], str(mine.id))  # same place twice -> one clone
    await _stop(owner, t, d1["id"], str(cached.id))
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new_trip = uuid.UUID(r.json()["id"])

    rows = (
        await db_session.execute(
            select(Stop, Place)
            .join(Day, Day.id == Stop.day_id)
            .join(Place, Place.id == Stop.place_id)
            .where(Day.trip_id == new_trip, Stop.deleted_at.is_(None))
            .order_by(Stop.position)
        )
    ).all()
    assert len(rows) == 3
    (_, p_a), (_, p_b), (_, p_c) = rows
    assert p_a.id != mine.id and p_a.id == p_b.id  # cloned once, shared within the copy
    assert p_c.id == cached.id  # shared cache reused
    assert p_a.external_ref is None
    assert (p_a.name, p_a.location, p_a.country_code, p_a.timezone, p_a.category) == (
        "My secret spot",
        mine.location,
        "PT",
        "Europe/Lisbon",
        "camp",
    )
    # Fields the public view hides are not copied.
    assert p_a.address is None and p_a.opening_hours is None
    assert p_a.price_hint_minor is None and p_a.price_hint_currency is None
    # The source trip still points at the original place.
    src_place_ids = set(
        await db_session.scalars(
            select(Stop.place_id)
            .join(Day, Day.id == Stop.day_id)
            .where(Day.trip_id == uuid.UUID(t), Stop.deleted_at.is_(None))
        )
    )
    assert src_place_ids == {mine.id, cached.id}
    await db_session.refresh(mine)
    assert mine.address == "Rua Privada 1"


async def test_copy_of_revoked_or_unknown_token_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    await owner.delete(f"/api/trips/{t}/share-link")
    copier = await make_actor("copier@example.com")
    for tok in (token, "nope"):
        r = await copier.post(f"/api/shared/{tok}/copy", {"start_date": "2028-01-10"})
        assert r.status_code == 404
    assert (await copier.get("/api/trips")).json() == []


async def test_copy_validates_start_date(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    for body in ({}, {"start_date": "nope"}, {"start_date": "2028-01-10", "extra": 1}):
        assert (await owner.post(f"/api/shared/{token}/copy", body)).status_code == 422


async def test_copy_failure_leaves_no_partial_trip(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips import itinerary_service

    owner, t, *_ = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    original = itinerary_service.create_stop
    calls = 0

    async def flaky(*args, **kwargs):  # type: ignore[no-untyped-def]
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("boom")
        return await original(*args, **kwargs)

    monkeypatch.setattr(itinerary_service, "create_stop", flaky)
    with pytest.raises(RuntimeError):
        await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    db_session.expire_all()
    assert len(list(await db_session.scalars(select(Trip)))) == 1
    assert len(list(await db_session.scalars(select(Day)))) == 2
    assert len(list(await db_session.scalars(select(Stop)))) == 3


async def test_owner_reads_share_link_status_without_token(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    r = await owner.get(f"/api/trips/{t}/share-link")
    assert r.status_code == 200 and r.json() == {
        "active": False,
        "created_at": None,
        "include_origin": False,
        "include_wishlist": False,
    }
    token = await _share(owner, t)
    r = await owner.get(f"/api/trips/{t}/share-link")
    body = r.json()
    assert (
        set(body)
        == {
            "active",
            "created_at",
            "include_origin",
            "include_wishlist",
        }
        and body["active"] is True
    )
    assert body["created_at"] is not None and token not in r.text
    await owner.delete(f"/api/trips/{t}/share-link")
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["active"] is False


async def test_share_link_status_is_owner_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    editor = await make_actor("editor@example.com")
    stranger = await make_actor("stranger@example.com")
    uid = (await editor.get("/api/auth/me")).json()["id"]
    db_session.add(TripMember(trip_id=uuid.UUID(t), user_id=uuid.UUID(uid), role="editor"))
    await db_session.commit()
    assert (await editor.get(f"/api/trips/{t}/share-link")).status_code == 403
    assert (await stranger.get(f"/api/trips/{t}/share-link")).status_code == 404
    assert (await _anon(owner).get(f"/api/trips/{t}/share-link")).status_code == 401


async def test_copy_returns_201_body_when_storing_legs_fails(
    make_actor, db_session, monkeypatch
) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy.exc import OperationalError

    from rumbo.trips import legs as legs_module

    owner, t, days, stops = await _setup(make_actor, db_session)
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()

    real_lock = legs_module.lock_trip

    async def boom(db, trip_id):  # type: ignore[no-untyped-def]
        await real_lock(db, trip_id)  # the transaction is open when the store then fails
        raise OperationalError("SELECT", {}, Exception("connection lost"))

    monkeypatch.setattr(legs_module, "lock_trip", boom)
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    assert r.json()["title"] == "Portugal" and r.json()["role"] == "owner"


async def test_public_view_destination_carries_only_name_coordinates_and_bbox(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner, t, *_ = await _setup(make_actor, db_session)
    dest = await _place(db_session, "Hamburg")
    row = await db_session.get(Place, uuid.UUID(dest))
    row.bbox = (9.7, 53.4, 10.3, 53.7)
    trip = await db_session.get(Trip, uuid.UUID(t))
    trip.destination_place_id = row.id
    await db_session.commit()
    token = await _share(owner, t)
    body = (await _anon(owner).get(f"/api/shared/{token}")).json()
    assert body["trip"]["destination"] == {
        "name": "Hamburg",
        "longitude": row.location[0],
        "latitude": row.location[1],
        "bbox": [9.7, 53.4, 10.3, 53.7],
    }
    assert "bbox" not in body["days"][0]["stops"][0]["place"]


async def test_public_view_destination_bbox_is_null_without_one(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, *_ = await _setup(make_actor, db_session)
    dest = await _place(db_session, "Oslo")
    trip = await db_session.get(Trip, uuid.UUID(t))
    trip.destination_place_id = uuid.UUID(dest)
    await db_session.commit()
    token = await _share(owner, t)
    body = (await _anon(owner).get(f"/api/shared/{token}")).json()
    assert body["trip"]["destination"]["bbox"] is None


async def test_copy_keeps_bbox_of_cloned_private_destination_and_stay(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    _use(owner, FakeRouter())
    t = await _trip(owner, start_date="2027-05-01", end_date="2027-05-02")
    dest = Place(
        name="My city", location=(9.99, 53.55), country_code="DE", timezone="Europe/Berlin"
    )
    dest.bbox = (9.7, 53.4, 10.3, 53.7)
    stay_place = Place(
        name="My stay area", location=(9.95, 53.56), country_code="DE", timezone="Europe/Berlin"
    )
    stay_place.bbox = (9.8, 53.5, 10.1, 53.6)
    db_session.add_all([dest, stay_place])
    await db_session.flush()
    trip_row = await db_session.get(Trip, uuid.UUID(t))
    assert trip_row is not None
    trip_row.destination_place_id = dest.id
    db_session.add(Stay(trip_id=trip_row.id, place_id=stay_place.id, position=0, nights=1))
    await db_session.commit()
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new_id = uuid.UUID(r.json()["id"])

    new_trip = await db_session.get(Trip, new_id)
    assert new_trip is not None and new_trip.destination_place_id is not None
    copied_dest = await db_session.get(Place, new_trip.destination_place_id)
    assert copied_dest is not None and copied_dest.id != dest.id
    assert copied_dest.bbox == (9.7, 53.4, 10.3, 53.7)
    copied_stay = (await db_session.scalars(select(Stay).where(Stay.trip_id == new_id))).one()
    copied_stay_place = await db_session.get(Place, copied_stay.place_id)
    assert copied_stay_place is not None and copied_stay_place.id != stay_place.id
    assert copied_stay_place.bbox == (9.8, 53.5, 10.1, 53.6)


async def test_public_view_lodging_has_name_and_coordinates_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, days, _ = await _setup(make_actor, db_session)
    await _add_lodging(db_session, t, days[:1], "Hotel Sol", notes="private")
    gone = await _add_lodging(db_session, t, days[1:], "Hostel Gone")
    gone.deleted_at = datetime.now(UTC)
    await db_session.commit()
    token = await _share(owner, t)
    body = (await _anon(owner).get(f"/api/shared/{token}")).json()
    assert body["days"][0]["lodging"]["name"] == "Hotel Sol"
    assert set(body["days"][0]["lodging"]) == {"name", "longitude", "latitude"}
    assert body["days"][1]["lodging"] is None
    assert "Hostel Gone" not in str(body)


async def test_copy_keeps_lodgings_on_matching_days_without_booking(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner, t, days, _ = await _setup(make_actor, db_session)
    booking_id = uuid.uuid4()
    db_session.add(  # a booking row is needed for the FK
        Booking(id=booking_id, trip_id=uuid.UUID(t), type="accommodation", provider="Hotel Sol")
    )
    await db_session.commit()
    src = await _add_lodging(
        db_session, t, days, "Hotel Sol", notes="late check-in", booking_id=booking_id
    )
    await _add_lodging(db_session, t, [], "Hostel Gone", deleted=True)
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new_id = uuid.UUID(r.json()["id"])
    new_lodgings = list(
        await db_session.scalars(
            select(Lodging).where(Lodging.trip_id == new_id, Lodging.deleted_at.is_(None))
        )
    )
    assert len(new_lodgings) == 1  # shared by both days, deleted one not copied
    copy = new_lodgings[0]
    assert copy.id != src.id
    assert copy.booking_id is None
    assert copy.notes is None
    place = await db_session.get(Place, copy.place_id)
    assert place is not None and place.name == "Hotel Sol"
    new_days = list(
        await db_session.scalars(
            select(Day)
            .where(Day.trip_id == new_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    )
    assert [d.lodging_id for d in new_days] == [copy.id, copy.id]
    # the source is untouched
    old = await db_session.get(Lodging, src.id)
    assert old is not None and old.booking_id == booking_id


async def _with_origin(make_actor, db_session):  # type: ignore[no-untyped-def]
    from tests.trips.test_trip_destination_api import _cached

    owner, t, days, stops = await _setup(make_actor, db_session)
    home = await _cached(db_session, "Casa Secreta")
    r = await owner.patch(f"/api/trips/{t}", {"origin_place_id": str(home.id)})
    assert r.status_code == 200, r.text
    return owner, t, home


_ORIGIN_KEYS = {
    "trip.origin.name",
    "trip.origin.longitude",
    "trip.origin.latitude",
    "origin_legs[].origin_end",
    "origin_legs[].stop_id",
    "origin_legs[].mode",
    "origin_legs[].distance_m",
    "origin_legs[].duration_s",
    "origin_legs[].geometry",
}


async def test_new_link_hides_origin_and_reports_flag(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    token = await _share(owner, t)
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_origin"] is False
    r = await _anon(owner).get(f"/api/shared/{token}")
    body = r.json()
    assert body["trip"]["origin"] is None and body["origin_legs"] == []
    assert _keys(body).isdisjoint(_ORIGIN_KEYS)
    assert "Casa Secreta" not in r.text and str(home.id) not in r.text


async def test_post_with_include_origin_creates_opted_in_link(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    r = await owner.post(f"/api/trips/{t}/share-link", {"include_origin": True})
    assert r.status_code == 201, r.text
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_origin"] is True
    body = (await _anon(owner).get(f"/api/shared/{r.json()['token']}")).json()
    assert body["trip"]["origin"] == {"name": "Casa Secreta", "longitude": -9.14, "latitude": 38.72}
    # Exact set: the (separately pinned) flag-off key set plus the origin keys, nothing else.
    off_token = (await owner.post(f"/api/trips/{t}/share-link")).json()["token"]
    off_keys = _keys((await _anon(owner).get(f"/api/shared/{off_token}")).json())
    assert _keys(body) == off_keys | _ORIGIN_KEYS
    assert set(body["trip"]["origin"]) == {"name", "longitude", "latitude"}
    assert {frozenset(leg) for leg in body["origin_legs"]} == {
        frozenset(k.removeprefix("origin_legs[].") for k in _ORIGIN_KEYS if "origin_legs" in k)
    }
    assert str(home.id) not in json.dumps(body)
    r = await owner.post(f"/api/trips/{t}/share-link", {"include_origin": True})
    r = await owner.post(f"/api/trips/{t}/share-link", {})
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_origin"] is False


async def test_patch_toggles_origin_on_same_token(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    token = await _share(owner, t)
    anon = _anon(owner)
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": True})
    assert r.status_code == 200 and r.json()["include_origin"] is True
    assert token not in r.text and "token" not in r.json()
    body = (await anon.get(f"/api/shared/{token}")).json()
    assert body["trip"]["origin"]["name"] == "Casa Secreta"
    assert sorted(leg["origin_end"] for leg in body["origin_legs"]) == ["end", "start"]
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": False})
    assert r.status_code == 200
    body = (await anon.get(f"/api/shared/{token}")).json()
    assert body["trip"]["origin"] is None and body["origin_legs"] == []


async def test_patch_without_active_link_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": True})
    assert r.status_code == 404
    await _share(owner, t)
    await owner.delete(f"/api/trips/{t}/share-link")
    r = await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": True})
    assert r.status_code == 404


async def test_patch_is_owner_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    await _share(owner, t)
    editor = await make_actor("editor@example.com")
    viewer = await make_actor("viewer@example.com")
    stranger = await make_actor("stranger@example.com")
    for actor, role in ((editor, "editor"), (viewer, "viewer")):
        uid = (await actor.get("/api/auth/me")).json()["id"]
        db_session.add(TripMember(trip_id=uuid.UUID(t), user_id=uuid.UUID(uid), role=role))
    await db_session.commit()
    body = {"include_origin": True}
    assert (await editor.patch(f"/api/trips/{t}/share-link", body)).status_code == 403
    assert (await viewer.patch(f"/api/trips/{t}/share-link", body)).status_code == 403
    assert (await stranger.patch(f"/api/trips/{t}/share-link", body)).status_code == 404
    assert (await _anon(owner).patch(f"/api/trips/{t}/share-link", json=body)).status_code == 401
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_origin"] is False


async def test_deleted_origin_place_counts_as_no_origin(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    token = await _share(owner, t)
    await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": True})
    home.deleted_at = datetime.now(UTC)
    await db_session.commit()
    body = (await _anon(owner).get(f"/api/shared/{token}")).json()
    assert body["trip"]["origin"] is None and body["origin_legs"] == []
    copier = await make_actor("copier@example.com")
    _use(copier, FakeRouter())
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201 and r.json()["origin_place_id"] is None


async def _origin_leg_count(db_session, trip: str) -> int:  # type: ignore[no-untyped-def]
    legs = await db_session.scalars(
        select(RouteLeg).where(
            RouteLeg.trip_id == uuid.UUID(trip),
            RouteLeg.deleted_at.is_(None),
            RouteLeg.origin_end.is_not(None),
        )
    )
    return len(list(legs))


async def test_copy_drops_origin_unless_link_opted_in(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    token = await _share(owner, t)
    copier = await make_actor("copier@example.com")
    _use(copier, FakeRouter())
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    assert r.json()["origin_place_id"] is None
    assert await _origin_leg_count(db_session, r.json()["id"]) == 0

    await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": True})
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-02-10"})
    assert r.status_code == 201, r.text
    assert r.json()["origin_place_id"] == str(home.id)
    assert await _origin_leg_count(db_session, r.json()["id"]) == 2

    await owner.patch(f"/api/trips/{t}/share-link", {"include_origin": False})
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-03-10"})
    assert r.json()["origin_place_id"] is None


async def test_patch_needs_sign_in_and_csrf(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, home = await _with_origin(make_actor, db_session)
    await _share(owner, t)
    body = {"include_origin": True}
    r = await _anon(owner).patch(f"/api/trips/{t}/share-link", json=body)
    assert r.status_code == 401
    r = await owner.client.patch(f"/api/trips/{t}/share-link", json=body)
    assert r.status_code == 403  # no CSRF header
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_origin"] is False


@pytest.mark.parametrize(
    "body", [{}, {"include_origin": "x"}, {"include_origin": True, "extra": 1}]
)
async def test_invalid_share_link_bodies_are_422_and_change_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, body
) -> None:
    owner, t, home = await _with_origin(make_actor, db_session)
    await _share(owner, t)
    r = await owner.patch(f"/api/trips/{t}/share-link", body)
    assert r.status_code == 422
    assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_origin"] is False
    # POST: a bad value or extra key is rejected too ({} is valid and means off).
    if body:
        r = await owner.post(f"/api/trips/{t}/share-link", body)
        assert r.status_code == 422
        assert (await owner.get(f"/api/trips/{t}/share-link")).json()["include_origin"] is False


async def test_copy_carries_camper_dimensions_but_public_view_hides_them(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await make_actor("owner@example.com")
    _use(owner, FakeRouter())
    t = await _trip(
        owner,
        start_date="2027-05-01",
        end_date="2027-05-02",
        vehicle_profile="camper",
        vehicle_height_m=3.2,
        vehicle_width_m=2.3,
        vehicle_length_m=7.5,
        vehicle_weight_t=3.5,
    )
    token = await _share(owner, t)
    public = (await _anon(owner).get(f"/api/shared/{token}")).json()
    dumped = json.dumps(public)
    for name in ("vehicle_height_m", "vehicle_width_m", "vehicle_length_m", "vehicle_weight_t"):
        assert name not in dumped
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new = r.json()
    assert new["vehicle_profile"] == "camper"
    assert new["vehicle_height_m"] == 3.2 and new["vehicle_width_m"] == 2.3
    assert new["vehicle_length_m"] == 7.5 and new["vehicle_weight_t"] == 3.5


async def test_share_page_does_not_carry_the_open_confirmation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, _, stops = await _setup(make_actor, db_session)
    r = await owner.patch(
        f"/api/trips/{t}/stops/{stops[0]['id']}", {"hours_confirmed_for": "2027-05-01"}
    )
    assert r.status_code == 200, r.text
    token = await _share(owner, t)
    body = (await _anon(owner).get(f"/api/shared/{token}")).text
    assert "hours_confirmed" not in body
