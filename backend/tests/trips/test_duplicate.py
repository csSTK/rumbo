import uuid
from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy import select

from rumbo.checklist.models import ChecklistItem
from rumbo.config import get_settings
from rumbo.integrations.routing import get_router
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip, TripMember
from rumbo.trips.snapshot import build_snapshot
from rumbo.wishlist.models import WishlistItem
from tests.helpers.routing import FakeRouter
from tests.helpers.trips import _trip
from tests.trips.test_sharing import _anon
from tests.trips.test_snapshot import SECRETS, _uid, _world

# `_world` signs owner@ (owner) and member@ (editor) in; signing the same address in again gives a
# further client of the same user, so the tests pick the acting user by e-mail.
OWNER, MEMBER = "owner@example.com", "member@example.com"


async def _as(make_actor, email):  # type: ignore[no-untyped-def]
    actor = await make_actor(email)
    actor.app.dependency_overrides[get_router] = lambda: FakeRouter()
    return actor


async def _post(actor, trip_id, body=None):  # type: ignore[no-untyped-def]
    return await actor.post(f"/api/trips/{trip_id}/duplicate", {} if body is None else body)


async def _rows(db, model, trip_id):  # type: ignore[no-untyped-def]
    return list(await db.scalars(select(model).where(model.trip_id == trip_id)))


@pytest.mark.parametrize("role", ["owner", "editor", "viewer"])
async def test_every_member_role_can_duplicate_and_owns_the_copy(  # type: ignore[no-untyped-def]
    make_actor, db_session, role
) -> None:
    trip, _ = await _world(make_actor, db_session)
    if role == "viewer":
        member = await db_session.scalar(select(TripMember).where(TripMember.role == "editor"))
        member.role = "viewer"
        await db_session.flush()
    email = OWNER if role == "owner" else MEMBER
    actor = await _as(make_actor, email)
    r = await _post(actor, trip.id)
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["id"] != str(trip.id) and body["title"] == "Portugal" and body["role"] == "owner"
    new = uuid.UUID(body["id"])
    members = await _rows(db_session, TripMember, new)
    assert [(m.user_id, m.role) for m in members] == [(await _uid(actor), "owner")]


async def test_non_member_unknown_and_deleted_trip_are_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    outsider = await _as(make_actor, "outsider@example.com")
    assert (await _post(outsider, trip.id)).status_code == 404
    owner = await _as(make_actor, OWNER)
    assert (await _post(owner, uuid.uuid4())).status_code == 404
    assert (await owner.delete(f"/api/trips/{trip.id}")).status_code == 204
    assert (await _post(owner, trip.id)).status_code == 404


async def test_needs_session_and_csrf(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await _as(make_actor, OWNER)
    t = await _trip(owner)
    assert (await _anon(owner).post(f"/api/trips/{t}/duplicate", json={})).status_code == 401
    assert (await owner.client.post(f"/api/trips/{t}/duplicate", json={})).status_code == 403


async def test_copy_has_member_parts_and_none_of_the_excluded_kinds(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    trip, _ = await _world(make_actor, db_session)
    member = await _as(make_actor, MEMBER)
    r = await _post(member, trip.id, {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new = uuid.UUID(r.json()["id"])
    nt = await db_session.get(Trip, new)
    assert nt is not None
    assert (nt.travel_style, nt.vehicle_profile) == ("road_trip", "car")
    assert nt.max_drive_minutes_per_day == 300
    # camper dimensions and fuel settings travel along; the trip-currency price is recomputed
    assert nt.vehicle_height_m == Decimal("3.10") and nt.vehicle_weight_t == Decimal("3.5")
    assert nt.fuel_consumption_per_100 == Decimal("8.50")
    assert nt.fuel_price == Decimal("1.7500") and nt.fuel_price_currency == "EUR"
    assert nt.fuel_price_trip != Decimal("1.234567")
    assert nt.destination_place_id is not None and nt.origin_place_id is not None
    stays = sorted(await _rows(db_session, Stay, new), key=lambda s: s.position)
    assert [s.nights for s in stays] == [1, 2] and all(s.notes is None for s in stays)
    lodgings = await _rows(db_session, Lodging, new)
    assert [lod.notes for lod in lodgings] == ["doorcode-4711-marker"]
    assert all(lod.booking_id is None for lod in lodgings)
    days = sorted(await _rows(db_session, Day, new), key=lambda d: d.position)
    assert [d.title for d in days] == ["Arrive", "Go north"]
    assert days[0].notes == "day note one" and days[0].lodging_id == lodgings[0].id
    stops = list(
        await db_session.scalars(
            select(Stop).where(Stop.day_id == days[0].id).order_by(Stop.position)
        )
    )
    assert [s.notes for s in stops] == ["stop note a", None]
    assert days[0].overnight_stop_id == stops[1].id
    items = list(
        await db_session.scalars(
            select(ChecklistItem)
            .where(ChecklistItem.trip_id == new)
            .order_by(ChecklistItem.position)
        )
    )
    assert [(i.title, i.position, i.private_user_id) for i in items] == [
        ("Tent", 0, None),
        ("Passport", 1, None),
    ]
    wish = list(
        await db_session.scalars(
            select(WishlistItem).where(WishlistItem.trip_id == new).order_by(WishlistItem.position)
        )
    )
    assert [(w.note, w.category, w.position) for w in wish] == [
        ("try port", "food", 0),
        (None, None, 1),
    ]
    assert {w.added_by_user_id for w in wish} == {await _uid(member)}
    await _assert_nothing_excluded(db_session, new)


async def _assert_nothing_excluded(db, new: uuid.UUID) -> None:  # type: ignore[no-untyped-def]
    from rumbo.bookings.models import Booking
    from rumbo.budget.models import Expense
    from rumbo.journal.models import JournalEntry, JournalPhoto, TripTrack
    from rumbo.notes.models import PrivateNote
    from rumbo.polls.models import Poll
    from rumbo.trips.models import DayAbsence

    for model in (Booking, Expense, PrivateNote, Poll, DayAbsence):
        assert await _rows(db, model, new) == [], model
    day_ids = [d.id for d in await _rows(db, Day, new)]
    for model in (JournalEntry, JournalPhoto, TripTrack):
        found = await db.scalars(select(model).where(model.day_id.in_(day_ids)))
        assert list(found) == [], model
    assert [i.title for i in await _rows(db, ChecklistItem, new) if i.private_user_id] == []
    texts = [
        n
        for row in (
            await _rows(db, Day, new) + await _rows(db, Stay, new) + await _rows(db, Lodging, new)
        )
        for n in [getattr(row, "notes", None), getattr(row, "title", None)]
        if n
    ]
    for secret in SECRETS:
        assert not any(secret in text for text in texts), secret


async def test_source_trip_is_unchanged(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    await db_session.flush()
    models = [Trip, Place, Stay, Day, Stop, Lodging, ChecklistItem, WishlistItem, TripMember]

    async def state() -> list[tuple[str, int, object]]:
        out = []
        for model in models:
            for row in await db_session.scalars(select(model)):
                if getattr(row, "id", None) is not None and getattr(row, "version", None):
                    out.append((str(row.id), row.version, row.updated_at))
        return sorted(out)

    before = await state()
    assert before
    actor = await _as(make_actor, OWNER)
    assert (await _post(actor, trip.id, {"title": "Copy"})).status_code == 201
    after = await state()
    assert [row for row in after if row in before] == before  # every source row as it was


async def test_title_defaults_to_source_and_can_be_overridden(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await _as(make_actor, OWNER)
    t = await _trip(owner, title="Alps")
    assert (await _post(owner, t)).json()["title"] == "Alps"
    assert (await _post(owner, t, {"title": "  Alps again "})).json()["title"] == "Alps again"


@pytest.mark.parametrize("title", ["", "   ", "x" * 201])
async def test_invalid_title_is_422(make_actor, db_session, title) -> None:  # type: ignore[no-untyped-def]
    owner = await _as(make_actor, OWNER)
    t = await _trip(owner)
    assert (await _post(owner, t, {"title": title})).status_code == 422


async def test_unknown_field_and_bad_date_are_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await _as(make_actor, OWNER)
    t = await _trip(owner)
    assert (await _post(owner, t, {"bogus": 1})).status_code == 422
    assert (await _post(owner, t, {"start_date": "not-a-date"})).status_code == 422


async def test_start_date_spans_the_day_count_not_the_source_span_and_unset_is_undated(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    owner = await _as(make_actor, OWNER)
    t = await _trip(owner, start_date="2027-05-01", end_date="2027-05-04")
    await owner.post(f"/api/trips/{t}/days", {})
    await owner.post(f"/api/trips/{t}/days", {})
    dated = (await _post(owner, t, {"start_date": "2028-01-10"})).json()
    # source dates span 4 days but it has 2 days: the copy spans the day count (start + days - 1)
    assert (dated["start_date"], dated["end_date"]) == ("2028-01-10", "2028-01-11")
    undated = (await _post(owner, t)).json()
    assert undated["start_date"] is None and undated["end_date"] is None
    days = await _rows(db_session, Day, uuid.UUID(undated["id"]))
    assert len(days) == 2
    assert date.fromisoformat(dated["start_date"]) == date(2028, 1, 10)


async def test_duplicate_is_rate_limited_per_user(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await _as(make_actor, OWNER)
    t = await _trip(owner)
    base = owner.app.dependency_overrides[get_settings]()
    s = base.model_copy(update={"template_rate_limit": 2})
    owner.app.dependency_overrides[get_settings] = lambda: s
    assert (await _post(owner, t)).status_code == 201
    assert (await _post(owner, t)).status_code == 201
    r = await _post(owner, t)
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    assert "retry-after" in r.headers


async def test_copy_and_share_page_do_not_carry_the_open_confirmation(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    trip, _ = await _world(make_actor, db_session)
    days = select(Day.id).where(Day.trip_id == trip.id)
    for stop in await db_session.scalars(select(Stop).where(Stop.day_id.in_(days))):
        stop.hours_confirmed_for = date(2027, 5, 1)
    await db_session.commit()
    member = await _as(make_actor, MEMBER)
    r = await _post(member, trip.id, {"start_date": "2027-05-01"})
    assert r.status_code == 201, r.text
    new_days = select(Day.id).where(Day.trip_id == uuid.UUID(r.json()["id"]))
    copied = list(await db_session.scalars(select(Stop).where(Stop.day_id.in_(new_days))))
    assert copied and all(s.hours_confirmed_for is None for s in copied)
    for profile in ("member", "share"):
        snapshot = await build_snapshot(db_session, trip, profile)
        assert "hours_confirmed" not in snapshot.model_dump_json()
