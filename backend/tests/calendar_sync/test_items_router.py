"""`/api/trips/{id}/calendar-link/items`: the caller's pending removals and notes."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from rumbo.bookings.models import Booking
from rumbo.calendar_sync.models import CalendarEventMap, TripCalendarLink
from rumbo.integrations.calendar.base import CalendarInfo
from rumbo.integrations.calendar.fake import FakeCalendarProvider
from tests.calendar_sync.conftest import FakeProviders, use_providers
from tests.calendar_sync.test_links_router import connect, put
from tests.helpers.trips import _day, _place, _stop, _trip


def url(trip: str, tail: str = "") -> str:
    return f"/api/trips/{trip}/calendar-link/items{tail}"


@pytest.fixture
def providers() -> FakeProviders:
    p = FakeProviders()
    p.calendar = FakeCalendarProvider([CalendarInfo(id="cal-a", name="Holidays", primary=True)])
    return p


async def setup(make_actor, db_session, providers, role: str = "owner"):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner)
    day = await _day(owner, tid)
    stop = await _stop(owner, tid, day["id"], await _place(db_session))
    me = owner
    if role != "owner":
        me = await make_actor("me@example.com")
        assert (await owner.invite(tid, "me@example.com", role)).status_code == 201
    use_providers(me, providers)
    await connect(me, db_session)
    assert (await put(me, tid, "cal-a")).status_code == 200
    return owner, me, tid, day, stop


async def add_row(db_session, tid: str, **values):  # type: ignore[no-untyped-def]
    link = await db_session.scalar(
        select(TripCalendarLink).where(TripCalendarLink.trip_id == uuid.UUID(tid))
    )
    sid = values.pop("subject_id")
    kind = values.pop("subject_kind", "stop")
    row = CalendarEventMap(
        link_id=link.id,
        subject_kind=kind,
        subject_id=uuid.UUID(sid),
        rumbo_id=f"{kind}:{sid}",
        remote_id=f"r-{sid}",
        content_hash="h",
        **values,
    )
    db_session.add(row)
    await db_session.commit()
    return row


async def test_lists_pending_removals_and_recent_notes_with_ids(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    _, me, tid, day, stop = await setup(make_actor, db_session, providers)
    await add_row(db_session, tid, subject_id=stop["id"], state="pending_removal")
    await add_row(
        db_session,
        tid,
        subject_id=day["id"],
        subject_kind="day",
        note_code="readonly_reverted",
        note_at=datetime.now(UTC),
    )
    old = str(uuid.uuid4())
    await add_row(
        db_session,
        tid,
        subject_id=old,
        subject_kind="lodging_in",
        note_code="readonly_reverted",
        note_at=datetime.now(UTC) - timedelta(days=8),
    )
    r = await me.get(url(tid))
    assert r.status_code == 200, r.text
    items = {i["subject_kind"]: i for i in r.json()}
    assert set(items) == {"stop", "day"}
    assert items["stop"]["state"] == "pending_removal"
    assert items["stop"]["stop_id"] == stop["id"] and items["stop"]["day_id"] == day["id"]
    assert items["day"]["note_code"] == "readonly_reverted" and items["day"]["day_id"] == day["id"]
    assert "remote_id" not in items["stop"]


async def test_confirm_deletes_the_stop_as_that_user_and_the_item_goes(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    owner, me, tid, _, stop = await setup(make_actor, db_session, providers)
    row = await add_row(db_session, tid, subject_id=stop["id"], state="pending_removal")
    r = await me.post(url(tid, f"/{row.id}/confirm"))
    assert r.status_code == 204, r.text
    sync = (await owner.get("/api/sync")).json()
    gone = next(s for s in sync["stops"] if s["id"] == stop["id"])
    assert gone["deleted_at"] is not None
    assert (await me.get(url(tid))).json() == []
    assert (await me.post(url(tid, f"/{row.id}/confirm"))).status_code == 404


async def test_keep_makes_the_next_push_recreate_the_event(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    _, me, tid, _, stop = await setup(make_actor, db_session, providers)
    row = await add_row(db_session, tid, subject_id=stop["id"], state="pending_removal")
    r = await me.post(url(tid, f"/{row.id}/keep"))
    assert r.status_code == 204, r.text
    await db_session.rollback()
    await db_session.refresh(row)
    assert row.state == "synced" and row.remote_id == "" and row.content_hash == ""
    link = await db_session.scalar(select(TripCalendarLink))
    assert link.last_pushed_at is None
    assert (await me.get(url(tid))).json() == []


async def test_dismiss_note_clears_the_note(make_actor, db_session, providers) -> None:  # type: ignore[no-untyped-def]
    _, me, tid, day, _ = await setup(make_actor, db_session, providers)
    row = await add_row(
        db_session,
        tid,
        subject_id=day["id"],
        subject_kind="day",
        note_code="readonly_reverted",
        note_at=datetime.now(UTC),
    )
    assert (await me.post(url(tid, f"/{row.id}/dismiss-note"))).status_code == 204
    assert (await me.get(url(tid))).json() == []
    await db_session.rollback()
    await db_session.refresh(row)
    assert row.note_code is None and row.note_at is None


async def test_viewer_may_list_and_dismiss_but_not_confirm(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    _, me, tid, day, stop = await setup(make_actor, db_session, providers, "viewer")
    pending = await add_row(db_session, tid, subject_id=stop["id"], state="pending_removal")
    note = await add_row(
        db_session,
        tid,
        subject_id=day["id"],
        subject_kind="day",
        note_code="viewer_reverted",
        note_at=datetime.now(UTC),
    )
    assert (await me.get(url(tid))).status_code == 200
    assert (await me.post(url(tid, f"/{pending.id}/confirm"))).status_code == 403
    assert (await me.post(url(tid, f"/{note.id}/dismiss-note"))).status_code == 204


async def test_other_members_links_and_foreign_trips_are_404(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    owner, me, tid, _, stop = await setup(make_actor, db_session, providers, "editor")
    row = await add_row(db_session, tid, subject_id=stop["id"], state="pending_removal")
    # The owner is a member of the trip but has no link of their own.
    assert (await owner.get(url(tid))).status_code == 404
    for action in ("confirm", "keep", "dismiss-note"):
        assert (await owner.post(url(tid, f"/{row.id}/{action}"))).status_code == 404
    stranger = await make_actor("stranger@example.com")
    assert (await stranger.get(url(tid))).status_code == 404
    assert (await stranger.post(url(tid, f"/{row.id}/confirm"))).status_code == 404
    assert (await me.post(url(tid, f"/{uuid.uuid4()}/confirm"))).status_code == 404


async def test_booking_note_without_a_stop_lands_on_the_departure_day_in_the_place_zone(
    make_actor, db_session, providers
) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    tid = await _trip(owner, start_date="2026-06-10", end_date="2026-06-12")
    days = [await _day(owner, tid) for _ in range(3)]
    use_providers(owner, providers)
    await connect(owner, db_session)
    assert (await put(owner, tid, "cal-a")).status_code == 200
    place = await _place(db_session)  # Europe/Lisbon, UTC+1 in June
    loose = Booking(
        trip_id=uuid.UUID(tid),
        type="flight",
        starts_at=datetime(2026, 6, 10, 23, 30, tzinfo=UTC),  # 00:30 on 11 June in Lisbon
        start_place_id=uuid.UUID(place),
    )
    linked = Booking(
        trip_id=uuid.UUID(tid),
        type="train",
        stop_id=uuid.UUID((await _stop(owner, tid, days[2]["id"], place))["id"]),
        starts_at=datetime(2026, 6, 10, 8, tzinfo=UTC),
    )
    db_session.add_all([loose, linked])
    await db_session.commit()
    for b in (loose, linked):
        await add_row(
            db_session,
            tid,
            subject_id=str(b.id),
            subject_kind="booking",
            note_code="readonly_reverted",
            note_at=datetime.now(UTC),
        )
    r = await owner.get(url(tid))
    assert r.status_code == 200, r.text
    by_booking = {i["booking_id"]: i for i in r.json()}
    assert by_booking[str(loose.id)]["day_id"] == days[1]["id"]
    assert by_booking[str(linked.id)]["day_id"] == days[2]["id"]
