import logging
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import delete, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings.models import Booking, BookingTraveller, TransportStatus
from rumbo.jobs import on_trip_reminders
from rumbo.jobs.push_delivery import deliver_pushes
from rumbo.jobs.registry import JOBS
from rumbo.notifications.models import Notification, PushMute, PushSubscription, ReminderLedger
from rumbo.notifications.reminders import create_due_reminders
from rumbo.trips.models import Day, Lodging, Place, Trip, TripMember
from tests.helpers.push import FakePushSender, login_session_id

Maker = async_sessionmaker[AsyncSession]
TITLE = "Secret Trip Title"
EP = "https://fcm.googleapis.com/fcm/send/"
START = datetime(2026, 6, 10, 12, 0, tzinfo=UTC)


@pytest.fixture(autouse=True)
async def _cleanup(maker: Maker) -> AsyncIterator[None]:
    yield
    async with maker() as s:
        await s.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        await s.execute(delete(Trip).where(Trip.title == TITLE))
        await s.execute(
            delete(Place).where(
                Place.name.like("inb-rem-%")
                | ((Place.name == "") & Place.category.in_(["hotel", "cafe"]))
            )
        )
        await s.commit()


class World:
    def __init__(self, maker: Maker) -> None:
        self.maker = maker
        self.trip_id: uuid.UUID
        self.users: dict[str, User] = {}

    async def add(self, *objs: Any) -> None:
        async with self.maker() as s:
            s.add_all(objs)
            await s.commit()

    async def login(self, user: User) -> uuid.UUID:
        async with self.maker() as s:
            session_id = await login_session_id(s, user.id)
            await s.commit()
            return session_id

    async def user(self, name: str, role: str = "editor", locale: str = "en") -> User:
        user = User(email=f"inb-rem-{uuid.uuid4().hex[:8]}@example.com", locale=locale)
        await self.add(user)
        await self.add(TripMember(trip_id=self.trip_id, user_id=user.id, role=role))
        self.users[name] = user
        return user

    async def booking(self, type_: str = "flight", **kw: Any) -> Booking:
        kw.setdefault("starts_at", START)
        b = Booking(trip_id=self.trip_id, type=type_, **kw)
        await self.add(b)
        return b

    async def notes(self, kind: str | None = None) -> list[Notification]:
        async with self.maker() as s:
            q = select(Notification).where(Notification.trip_id == self.trip_id)
            if kind:
                q = q.where(Notification.kind == kind)
            return list((await s.scalars(q)).all())

    async def ledger(self) -> int:
        async with self.maker() as s:
            return (
                await s.scalar(
                    select(func.count())
                    .select_from(ReminderLedger)
                    .where(ReminderLedger.trip_id == self.trip_id)
                )
            ) or 0


@pytest.fixture
async def world(maker: Maker) -> World:
    w = World(maker)
    trip = Trip(title=TITLE, travel_style="city_trip", start_date=date(2026, 6, 10))
    await w.add(trip)
    w.trip_id = trip.id
    await w.user("owner", "owner")
    return w


async def _place(w: World, tz: str, name: str = "inb-rem-place") -> Place:
    p = Place(name=name, location=(0.0, 0.0), country_code="PT", timezone=tz)
    await w.add(p)
    return p


async def _run(w: World, now: datetime) -> int:
    return await create_due_reminders(w.maker, now)


def test_job_registered_every_five_minutes() -> None:
    assert on_trip_reminders.JOB in JOBS
    assert on_trip_reminders.JOB.name == "on_trip_reminders"
    assert on_trip_reminders.JOB.interval_seconds == 300


async def test_job_runs_the_service_with_the_sessionmaker(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(on_trip_reminders, "get_sessionmaker", lambda: world.maker)
    await world.booking("bus")
    async with world.maker() as s:
        assert await on_trip_reminders.JOB.func(s, START - timedelta(minutes=30)) == 1


@pytest.mark.parametrize(
    ("kind", "buffer"),
    [("flight", 120), ("train", 30), ("bus", 30), ("ferry", 60)],
)
async def test_time_to_leave_fires_at_due_not_before(world: World, kind: str, buffer: int) -> None:
    await world.booking(kind)
    due = START - timedelta(minutes=buffer)
    await _run(world, due - timedelta(minutes=1))
    assert await world.notes("time_to_leave") == []
    await _run(world, due)
    (note,) = await world.notes("time_to_leave")  # one per recipient (owner only)
    assert note.payload["mode"] == kind
    assert note.payload["time"] == "12:00"
    assert note.payload["url"] == f"/trips/{world.trip_id}/today"
    assert note.payload["trip"] == TITLE and "place" in note.payload
    assert note.payload["expires_at"] == START.isoformat()


@pytest.mark.parametrize(
    ("kind", "has"), [("flight", True), ("train", True), ("bus", False), ("ferry", False)]
)
async def test_check_in_only_for_flight_and_train(world: World, kind: str, has: bool) -> None:
    await world.booking(kind)
    due = START - timedelta(hours=24)
    assert await _run(world, due - timedelta(minutes=1)) == 0
    await _run(world, due)
    assert len(await world.notes("check_in")) == (1 if has else 0)


async def test_three_runs_create_one_notification_and_ledger_row(world: World) -> None:
    await world.booking("bus")
    now = START - timedelta(minutes=20)
    assert [await _run(world, now) for _ in range(3)] == [1, 0, 0]
    assert len(await world.notes()) == 1
    assert await world.ledger() == 1


async def test_deleted_notification_is_not_recreated(world: World) -> None:
    await world.booking("bus")
    now = START - timedelta(minutes=20)
    await _run(world, now)
    async with world.maker() as s:
        await s.execute(delete(Notification).where(Notification.trip_id == world.trip_id))
        await s.commit()
    assert await _run(world, now) == 0
    assert await world.notes() == []


async def test_moved_start_creates_exactly_one_new_reminder(world: World) -> None:
    b = await world.booking("bus")
    await _run(world, START - timedelta(minutes=20))
    new_start = START + timedelta(hours=3)
    async with world.maker() as s:
        row = await s.get_one(Booking, b.id)
        row.starts_at = new_start
        await s.commit()
    now = new_start - timedelta(minutes=10)
    assert await _run(world, now) == 1
    assert await _run(world, now) == 0
    assert len(await world.notes("time_to_leave")) == 2


async def test_nothing_after_start_and_new_booking_gets_reminder_next_run(world: World) -> None:
    await world.booking("bus")
    assert await _run(world, START) == 0
    assert await _run(world, START + timedelta(minutes=5)) == 0
    now = START + timedelta(hours=1)
    await world.booking("bus", starts_at=now + timedelta(minutes=10))
    assert await _run(world, now) == 1


async def test_booking_without_start_is_skipped(world: World) -> None:
    await world.booking("bus", starts_at=None)
    assert await _run(world, START) == 0


async def test_displayed_time_uses_booking_zone_then_place_zone(world: World) -> None:
    lisbon = await _place(world, "Europe/Lisbon")
    await world.booking("bus", timezone="Asia/Tokyo")
    await world.booking("bus", start_place_id=lisbon.id)
    await _run(world, START - timedelta(minutes=20))
    assert sorted(n.payload["time"] for n in await world.notes()) == ["13:00", "21:00"]


async def test_travellers_only_get_booking_reminders(world: World) -> None:
    a = await world.user("a")
    await world.user("b")
    b = await world.booking("bus")
    await world.add(BookingTraveller(booking_id=b.id, user_id=a.id, trip_id=world.trip_id))
    await _run(world, START - timedelta(minutes=20))
    assert [n.user_id for n in await world.notes()] == [a.id]


async def test_no_travellers_means_every_member(world: World) -> None:
    await world.user("v", "viewer")
    await world.booking("bus")
    await _run(world, START - timedelta(minutes=20))
    assert {n.user_id for n in await world.notes()} == {u.id for u in world.users.values()}


async def test_removed_member_gets_nothing(world: World) -> None:
    gone = await world.user("gone")
    await world.booking("bus")
    async with world.maker() as s:
        await s.execute(
            delete(TripMember).where(
                TripMember.trip_id == world.trip_id, TripMember.user_id == gone.id
            )
        )
        await s.commit()
    await _run(world, START - timedelta(minutes=20))
    assert {n.user_id for n in await world.notes()} == {world.users["owner"].id}


async def test_deleted_booking_deleted_trip_and_cancelled_transport_produce_nothing(
    world: World,
) -> None:
    now = START - timedelta(minutes=20)
    deleted = await world.booking("bus", deleted_at=now)
    cancelled = await world.booking("bus")
    await world.add(
        TransportStatus(
            booking_id=cancelled.id,
            trip_id=world.trip_id,
            service_date=START.date(),
            status="cancelled",
            fetched_at=START,
            provider="db",
        )
    )
    assert deleted.id != cancelled.id
    assert await _run(world, now) == 0
    await world.booking("bus")
    async with world.maker() as s:
        trip = await s.get_one(Trip, world.trip_id)
        trip.deleted_at = now
        await s.commit()
    assert await _run(world, now) == 0


async def _lodging(w: World, tz: str, positions: list[int], **place: Any) -> Lodging:
    p = await _place(w, tz, **place)
    lodging = Lodging(trip_id=w.trip_id, place_id=p.id)
    await w.add(lodging)
    await w.add(*[Day(trip_id=w.trip_id, position=pos, lodging_id=lodging.id) for pos in positions])
    return lodging


async def test_check_out_in_tokyo_fires_at_8_local_once_for_multiday_lodging(
    world: World,
) -> None:
    await world.user("v", "viewer")
    await _lodging(world, "Asia/Tokyo", [0, 1], name="inb-rem-hotel")
    # last day position 1 -> check-out 2026-06-12, 08:00 JST = 2026-06-11 23:00 UTC
    due = datetime(2026, 6, 11, 23, 0, tzinfo=UTC)
    assert await _run(world, due - timedelta(minutes=1)) == 0
    assert await _run(world, due) == 2
    assert await _run(world, due + timedelta(minutes=5)) == 0
    notes = await world.notes("lodging_check_out")
    assert {n.payload["place"] for n in notes} == {"inb-rem-hotel"}
    # the reminder is pointless after 12:00 local (03:00 UTC)
    assert {datetime.fromisoformat(n.payload["expires_at"]) for n in notes} == {
        datetime(2026, 6, 12, 3, 0, tzinfo=UTC)
    }
    assert {n.user_id for n in notes} == {u.id for u in world.users.values()}
    assert await _run(world, due - timedelta(hours=24)) == 0


async def test_check_out_not_after_noon_local(world: World) -> None:
    await _lodging(world, "Asia/Tokyo", [0])
    # check-out 2026-06-11: window 2026-06-10 23:00 .. 2026-06-11 03:00 UTC
    assert await _run(world, datetime(2026, 6, 11, 3, 0, tzinfo=UTC)) == 0
    assert await _run(world, datetime(2026, 6, 11, 2, 59, tzinfo=UTC)) == 1


async def test_check_out_on_lisbon_dst_change_day(maker: Maker, world: World) -> None:
    async with maker() as s:
        trip = await s.get_one(Trip, world.trip_id)
        trip.start_date = date(2026, 3, 28)
        await s.commit()
    await _lodging(world, "Europe/Lisbon", [0])
    # check-out 2026-03-29 (clocks go 01:00 -> 02:00 UTC+1): 08:00 local = 07:00 UTC
    assert await _run(world, datetime(2026, 3, 29, 6, 59, tzinfo=UTC)) == 0
    assert await _run(world, datetime(2026, 3, 29, 7, 0, tzinfo=UTC)) == 1


async def test_trip_without_start_date_has_no_check_out(maker: Maker, world: World) -> None:
    async with maker() as s:
        trip = await s.get_one(Trip, world.trip_id)
        trip.start_date = None
        await s.commit()
    await _lodging(world, "Asia/Tokyo", [0])
    assert await _run(world, datetime(2026, 6, 11, 0, 0, tzinfo=UTC)) == 0


async def test_deleted_lodging_has_no_check_out(maker: Maker, world: World) -> None:
    lodging = await _lodging(world, "Asia/Tokyo", [0])
    async with maker() as s:
        row = await s.get_one(Lodging, lodging.id)
        row.deleted_at = datetime(2026, 6, 1, tzinfo=UTC)
        await s.commit()
    assert await _run(world, datetime(2026, 6, 11, 0, 0, tzinfo=UTC)) == 0


async def test_one_failing_subject_does_not_abort_the_others(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    from rumbo.notifications import reminders

    bad = await world.booking("bus")
    await world.booking("bus")
    real = reminders._booking_reminders  # noqa: SLF001

    async def flaky(maker: Maker, booking_id: uuid.UUID, now: datetime) -> int:
        if booking_id == bad.id:
            raise RuntimeError("boom")
        return await real(maker, booking_id, now)

    monkeypatch.setattr(reminders, "_booking_reminders", flaky)
    assert await _run(world, START - timedelta(minutes=20)) == 1


async def test_logs_hold_no_titles_or_codes(
    world: World, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from rumbo.notifications import reminders

    async def boom(*_a: Any) -> int:
        raise RuntimeError("boom")

    await world.booking("bus", confirmation_code="SECRETCODE", provider="Provider")
    monkeypatch.setattr(reminders, "_booking_reminders", boom)
    with caplog.at_level(logging.DEBUG):
        await _run(world, START - timedelta(minutes=20))
    text = caplog.text
    assert TITLE not in text and "SECRETCODE" not in text and "inb-rem-" not in text


async def test_muted_reminders_group_keeps_row_but_sends_no_push(world: World) -> None:
    owner = world.users["owner"]
    await world.add(
        PushSubscription(
            user_id=owner.id,
            session_id=await world.login(owner),
            endpoint=f"{EP}rem1",
            p256dh="p",
            auth="a",
        ),
        PushMute(user_id=owner.id, kind_group="reminders"),
    )
    await world.booking("bus")
    now = START - timedelta(minutes=20)
    await _run(world, now)
    sender = FakePushSender()
    await deliver_pushes(world.maker, now, sender)
    assert len(await world.notes("time_to_leave")) == 1
    assert sender.sent == []


async def test_unmuted_reminder_pushes_once_across_two_delivery_runs(world: World) -> None:
    owner = world.users["owner"]
    await world.add(
        PushSubscription(
            user_id=owner.id,
            session_id=await world.login(owner),
            endpoint=f"{EP}rem2",
            p256dh="p",
            auth="a",
        )
    )
    await world.booking("bus")
    now = START - timedelta(minutes=20)
    await _run(world, now)
    sender = FakePushSender()
    await deliver_pushes(world.maker, now, sender)
    await deliver_pushes(world.maker, now, sender)
    assert len(sender.sent) == 1
    body = sender.sent[0][1]["body"]
    assert "bus" in body and "12:00" in body and TITLE in body


async def _unnamed_place(w: World, tz: str) -> Place:
    p = Place(name="", category="hotel", location=(0.0, 0.0), country_code="JP", timezone=tz)
    await w.add(p)
    return p


async def test_reminders_name_an_unnamed_place_by_category_in_each_recipients_language(
    world: World,
) -> None:
    await world.user("de", "editor", locale="de")
    p = await _unnamed_place(world, "Europe/Lisbon")
    await world.booking("train", start_place_id=p.id)
    await _run(world, START - timedelta(minutes=30))
    places = {n.payload["place"] for n in await world.notes("time_to_leave")}
    assert places == {"Hotel"}  # not an empty text
    p2 = Place(name="", category="cafe", location=(0.0, 0.0), country_code="PT", timezone="UTC")
    await world.add(p2)
    await world.booking("bus", start_place_id=p2.id)
    await _run(world, START - timedelta(minutes=30))
    notes = await world.notes("time_to_leave")
    by_user = {n.user_id: n.payload["place"] for n in notes if n.payload["mode"] == "bus"}
    assert sorted(by_user.values()) == ["Cafe", "Café"]
    assert by_user[world.users["de"].id] == "Café"


async def test_check_out_reminder_names_an_unnamed_lodging_place(world: World) -> None:
    await world.user("fr", "editor", locale="fr")
    p = await _unnamed_place(world, "Asia/Tokyo")
    lodging = Lodging(trip_id=world.trip_id, place_id=p.id)
    await world.add(lodging)
    await world.add(Day(trip_id=world.trip_id, position=0, lodging_id=lodging.id))
    await _run(world, datetime(2026, 6, 11, 0, 0, tzinfo=UTC))  # 09:00 JST on check-out day
    notes = await world.notes("lodging_check_out")
    assert {n.payload["place"] for n in notes} == {"Hotel", "Hôtel"}
