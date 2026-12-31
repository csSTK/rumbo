import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, time, timedelta

import pytest
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings.models import Booking, TransportStatus
from rumbo.bookings.schemas import BookingUpdate
from rumbo.bookings.service import update_booking
from rumbo.bookings.transport_status import (
    DELAY_NOTIFY_MINUTES,
    DELAY_STEP_MINUTES,
    MIN_TRANSFER_MINUTES,
    poll_transport_status,
)
from rumbo.integrations.transport import (
    TransportFailure,
    TransportNotFound,
    TransportOff,
    TransportRateLimited,
)
from rumbo.integrations.transport import TransportStatus as Status
from rumbo.notifications import service as notifications_service
from rumbo.notifications.models import Notification
from rumbo.notifications.reminders import create_due_reminders
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Place, Stop, Trip, TripMember
from tests.helpers.transport import FakeSource

DEP = datetime(2026, 11, 14, 10, 0, tzinfo=UTC)
ARR = DEP + timedelta(hours=2)
MIN = timedelta(minutes=1)


def st(status: str = "on_time", provider: str = "db", **kw: object) -> Status:
    base: dict[str, object] = {
        "scheduled_departure": DEP,
        "expected_departure": DEP,
        "scheduled_arrival": ARR,
        "expected_arrival": ARR,
        "departure_platform": "7",
        "delay_minutes": 0,
    }
    return Status(provider=provider, status=status, **{**base, **kw})  # type: ignore[arg-type]


def delayed(minutes: int, **kw: object) -> Status:
    return st(
        "delayed",
        delay_minutes=minutes,
        expected_departure=DEP + minutes * MIN,
        expected_arrival=ARR + minutes * MIN,
        **kw,
    )


class Env:
    """Committed data (the service uses its own sessions); the fixture deletes it again."""

    def __init__(self, maker: async_sessionmaker[AsyncSession], db: AsyncSession) -> None:
        self.maker = maker
        self.db = db
        self.places: list[Place] = []
        self.db_src = FakeSource("db", st())
        self.sbb_src = FakeSource("sbb", st(provider="sbb"))
        self.trip: Trip
        self.members: list[User] = []

    @property
    def sources(self) -> dict[str, FakeSource]:
        return {"db": self.db_src, "sbb": self.sbb_src}

    async def setup(self, country: str = "DE") -> Booking:
        db = self.db
        self.trip = Trip(title="Rail trip", travel_style="city_trip")
        db.add(self.trip)
        for i in range(2):
            u = User(email=f"ts-{uuid.uuid4().hex[:8]}-{i}@example.com")
            db.add(u)
            self.members.append(u)
        await db.flush()
        for i, u in enumerate(self.members):
            db.add(
                TripMember(trip_id=self.trip.id, user_id=u.id, role="owner" if i == 0 else "editor")
            )
        self.a = Place(
            name="Berlin Hbf",
            location=(13.37, 52.52),
            country_code=country,
            timezone="Europe/Berlin",
        )
        self.b = Place(
            name="Hamburg Hbf",
            location=(10.0, 53.55),
            country_code=country,
            timezone="Europe/Berlin",
        )
        db.add_all([self.a, self.b])
        await db.commit()
        self.places += [self.a, self.b]
        return await self.booking()

    async def place(self, name: str, country: str, tz: str) -> Place:
        p = Place(name=name, location=(8.5, 47.4), country_code=country, timezone=tz)
        self.db.add(p)
        await self.db.commit()
        self.places.append(p)
        return p

    async def booking(self, **kw: object) -> Booking:
        fields: dict[str, object] = {
            "trip_id": self.trip.id,
            "type": "train",
            "starts_at": DEP,
            "ends_at": ARR,
            "start_place_id": self.a.id,
            "end_place_id": self.b.id,
            "details": {"train_number": "ICE 578"},
            **kw,
        }
        b = Booking(**fields)
        self.db.add(b)
        await self.db.commit()
        return b

    async def poll(self, now: datetime) -> int:
        return await poll_transport_status(self.maker, now, self.sources)  # type: ignore[arg-type]

    async def row(self, booking: Booking) -> TransportStatus | None:
        async with self.maker() as s:
            return await s.scalar(
                select(TransportStatus).where(TransportStatus.booking_id == booking.id)
            )

    async def notes(self, kind: str | None = None) -> list[Notification]:
        q = select(Notification).where(Notification.trip_id == self.trip.id)
        if kind:
            q = q.where(Notification.kind == kind)
        async with self.maker() as s:
            return list((await s.scalars(q)).all())


@pytest.fixture
async def env(maker: async_sessionmaker[AsyncSession]) -> AsyncIterator[Env]:
    async with maker() as db:
        e = Env(maker, db)
        yield e
        await db.rollback()
        async with maker() as s:
            if hasattr(e, "trip"):
                await s.execute(delete(Trip).where(Trip.id == e.trip.id))
            await s.execute(delete(User).where(User.id.in_([u.id for u in e.members])))
            if e.places:
                await s.execute(delete(Place).where(Place.id.in_([p.id for p in e.places])))
            await s.commit()


# ---- cadence ----


async def test_not_polled_earlier_than_48h(env: Env) -> None:
    b = await env.setup()
    await env.poll(DEP - timedelta(hours=48, minutes=1))
    assert env.db_src.queries == []
    assert await env.row(b) is None


async def test_first_poll_within_24h_creates_row_and_passes_hints(env: Env) -> None:
    b = await env.setup()
    assert await env.poll(DEP - timedelta(hours=23)) == 1
    row = await env.row(b)
    assert row is not None
    assert row.trip_id == env.trip.id
    assert (row.status, row.provider, row.service_number, row.carrier_code) == (
        "on_time",
        "db",
        "578",
        "ICE",
    )
    assert row.service_date == DEP.date()
    q = env.db_src.queries[0]
    assert q.train_number == "ICE 578"
    assert q.origin_name == "Berlin Hbf" and q.destination_name == "Hamburg Hbf"
    assert q.scheduled_departure == DEP and q.scheduled_departure.tzinfo is not None
    assert q.scheduled_arrival == ARR


async def test_30_minute_window(env: Env) -> None:
    b = await env.setup()
    t0 = DEP - timedelta(hours=10)
    await env.poll(t0)
    await env.poll(t0 + 5 * MIN)
    await env.poll(t0 + 25 * MIN)
    assert len(env.db_src.queries) == 1
    await env.poll(t0 + 30 * MIN)
    assert len(env.db_src.queries) == 2
    assert await env.row(b) is not None


async def test_5_minute_window_from_3h_before(env: Env) -> None:
    await env.setup()
    t0 = DEP - timedelta(hours=2, minutes=30)
    await env.poll(t0)
    await env.poll(t0 + 2 * MIN)
    assert len(env.db_src.queries) == 1
    await env.poll(t0 + 5 * MIN)
    await env.poll(t0 + 10 * MIN)
    assert len(env.db_src.queries) == 3


async def test_stops_after_arrived(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = st("arrived")
    await env.poll(ARR + 1 * MIN)
    assert len(env.db_src.queries) == 1
    await env.poll(ARR + 10 * MIN)
    assert len(env.db_src.queries) == 1
    row = await env.row(b)
    assert row is not None and row.status == "arrived"


async def test_stops_after_arrival_plus_grace_even_if_not_arrived(env: Env) -> None:
    await env.setup()
    await env.poll(ARR + timedelta(hours=2))
    assert env.db_src.queries == []


async def test_polls_while_underway(env: Env) -> None:
    await env.setup()
    await env.poll(DEP + 30 * MIN)
    assert len(env.db_src.queries) == 1


# ---- eligibility / provider routing ----


async def test_ch_goes_to_sbb(env: Env) -> None:
    b = await env.setup("CH")
    await env.poll(DEP - timedelta(hours=1))
    assert env.db_src.queries == [] and len(env.sbb_src.queries) == 1
    row = await env.row(b)
    assert row is not None and row.provider == "sbb"


async def test_other_country_skipped(env: Env) -> None:
    b = await env.setup("FR")
    await env.poll(DEP - timedelta(hours=1))
    assert env.db_src.queries == [] and env.sbb_src.queries == []
    assert await env.row(b) is None


async def test_non_train_deleted_and_numberless_skipped(env: Env) -> None:
    await env.setup()
    bus = await env.booking(type="bus")
    nonum = await env.booking(details={})
    gone = await env.booking(deleted_at=DEP - timedelta(days=1))
    base = len(env.db_src.queries)
    await env.poll(DEP - timedelta(hours=1))
    for b in (bus, nonum, gone):
        assert await env.row(b) is None
    assert len(env.db_src.queries) - base == 1  # only the main train booking


async def test_far_tier_every_3h_from_48h(env: Env) -> None:
    b = await env.setup()
    await env.poll(DEP - timedelta(hours=49))
    assert env.db_src.queries == []
    t0 = DEP - timedelta(hours=47)
    await env.poll(t0)
    assert len(env.db_src.queries) == 1
    assert await env.row(b) is not None
    await env.poll(t0 + timedelta(hours=1))
    assert len(env.db_src.queries) == 1
    await env.poll(t0 + timedelta(hours=3))
    assert len(env.db_src.queries) == 2


# ---- results ----


async def test_off_skips_silently(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = TransportOff("db")
    await env.poll(DEP - timedelta(hours=1))
    assert await env.row(b) is None
    assert await env.notes() == []


async def test_not_found_and_failure_keep_last_row(env: Env) -> None:
    b = await env.setup()
    await env.poll(DEP - timedelta(hours=1))
    first = await env.row(b)
    assert first is not None
    env.db_src.result = TransportNotFound("db")
    await env.poll(DEP - timedelta(minutes=50))
    env.db_src.result = TransportFailure("db", "timeout")
    await env.poll(DEP - timedelta(minutes=40))
    row = await env.row(b)
    assert row is not None and row.status == "on_time" and row.version == first.version


async def test_not_found_without_row_creates_nothing(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = TransportNotFound("db")
    await env.poll(DEP - timedelta(hours=1))
    assert await env.row(b) is None


async def test_rate_limit_stops_provider_for_run(
    env: Env, caplog: pytest.LogCaptureFixture
) -> None:
    b = await env.setup()
    b2 = await env.booking(details={"train_number": "IC 100"})
    env.db_src.result = TransportRateLimited("db", 60)
    await env.poll(DEP - timedelta(hours=1))
    assert len(env.db_src.queries) == 1  # second booking not even tried
    assert await env.row(b) is None and await env.row(b2) is None
    assert await env.notes() == []


async def test_rate_limit_of_one_provider_does_not_block_other(env: Env) -> None:
    await env.setup("DE")
    env.db_src.result = TransportRateLimited("db", None)
    zrh = await env.place("Zürich HB", "CH", "Europe/Zurich")
    ch = await env.booking(start_place_id=zrh.id)
    await env.poll(DEP - timedelta(hours=1))
    assert len(env.sbb_src.queries) == 1
    assert await env.row(ch) is not None


async def test_update_overwrites_and_bumps_version(env: Env) -> None:
    b = await env.setup()
    await env.poll(DEP - timedelta(hours=1))
    first = await env.row(b)
    assert first is not None
    v = first.version
    env.db_src.result = delayed(3)
    await env.poll(DEP - timedelta(minutes=50))
    row = await env.row(b)
    assert row is not None and row.delay_minutes == 3 and row.version > v
    async with env.maker() as s:
        n = await s.scalar(select(func.count()).select_from(TransportStatus))
    assert n == 1


async def test_unchanged_poll_keeps_version_updated_at_and_fetched_at(env: Env) -> None:
    b = await env.setup()
    t0 = DEP - timedelta(hours=2, minutes=30)
    await env.poll(t0)
    first = await env.row(b)
    assert first is not None
    await env.poll(t0 + 5 * MIN)
    await env.poll(t0 + 10 * MIN)
    row = await env.row(b)
    assert row is not None
    assert len(env.db_src.queries) == 3  # the 5-minute cadence still runs
    assert (row.version, row.updated_at, row.fetched_at) == (
        first.version,
        first.updated_at,
        first.fetched_at,
    )


async def test_unchanged_poll_after_the_freshness_throttle_refreshes_fetched_at(
    env: Env,
) -> None:
    b = await env.setup()
    t0 = DEP - timedelta(hours=2, minutes=30)
    await env.poll(t0)
    first = await env.row(b)
    assert first is not None
    await env.poll(t0 + 15 * MIN)
    row = await env.row(b)
    assert row is not None
    assert row.fetched_at == t0 + 15 * MIN and row.version > first.version


async def test_a_real_change_between_unchanged_polls_bumps_the_version(env: Env) -> None:
    b = await env.setup()
    t0 = DEP - timedelta(hours=2, minutes=30)
    await env.poll(t0)
    first = await env.row(b)
    assert first is not None
    await env.poll(t0 + 5 * MIN)
    env.db_src.result = st(departure_platform="9", platform_changed=True)
    await env.poll(t0 + 10 * MIN)
    row = await env.row(b)
    assert row is not None
    assert row.departure_platform == "9" and row.version > first.version
    assert row.fetched_at == t0 + 10 * MIN


async def test_cancelled_then_recovered_updates_the_row_and_announces_a_new_cancel(
    env: Env,
) -> None:
    b = await env.setup()
    t0 = DEP - timedelta(hours=2, minutes=30)
    env.db_src.result = st("cancelled")
    await env.poll(t0)
    env.db_src.result = st()
    await env.poll(t0 + 5 * MIN)
    row = await env.row(b)
    assert row is not None and row.status == "on_time" and row.notified_status == "on_time"
    env.db_src.result = st("cancelled")
    await env.poll(t0 + 10 * MIN)
    assert len(await env.notes("transport_cancelled")) == 2 * len(env.members)


# ---- notifications ----


async def test_small_delay_never_notifies(env: Env) -> None:
    await env.setup()
    env.db_src.result = delayed(DELAY_NOTIFY_MINUTES - 1)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes() == []


async def test_delay_notifies_all_members_once(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = delayed(15)
    await env.poll(DEP - timedelta(hours=1))
    notes = await env.notes("transport_delay")
    assert {n.user_id for n in notes} == {u.id for u in env.members}
    assert len(notes) == 2
    p = notes[0].payload
    assert p == {
        "label": "ICE 578",
        "minutes": 15,
        "trip": "Rail trip",
        "url": f"/trips/{env.trip.id}/bookings/{b.id}",
        # stale once the (delayed) train has left
        "expires_at": (DEP + 15 * MIN).isoformat(),
    }
    await env.poll(DEP - timedelta(minutes=50))
    assert len(await env.notes("transport_delay")) == 2  # same delay: no repeat


async def test_delay_renotifies_only_on_step_growth_and_after_reset(env: Env) -> None:
    await env.setup()
    t = DEP - timedelta(hours=1)
    env.db_src.result = delayed(15)
    await env.poll(t)
    env.db_src.result = delayed(15 + DELAY_STEP_MINUTES - 1)
    await env.poll(t + 10 * MIN)
    assert len(await env.notes("transport_delay")) == 2
    env.db_src.result = delayed(15 + DELAY_STEP_MINUTES)
    await env.poll(t + 20 * MIN)
    assert len(await env.notes("transport_delay")) == 4
    env.db_src.result = st()  # back on time: reset
    await env.poll(t + 30 * MIN)
    env.db_src.result = delayed(12)
    await env.poll(t + 40 * MIN)
    assert len(await env.notes("transport_delay")) == 6


async def test_cancelled_notifies_once(env: Env) -> None:
    await env.setup()
    env.db_src.result = st("cancelled")
    await env.poll(DEP - timedelta(hours=1))
    await env.poll(DEP - timedelta(minutes=50))
    notes = await env.notes("transport_cancelled")
    assert len(notes) == 2
    assert set(notes[0].payload) == {"label", "trip", "url", "expires_at"}
    assert notes[0].payload["expires_at"] == DEP.isoformat()
    assert await env.notes("transport_delay") == []


async def test_platform_change_once_per_new_platform(env: Env) -> None:
    await env.setup()
    t = DEP - timedelta(hours=1)
    await env.poll(t)  # platform 7, no change
    assert await env.notes() == []
    env.db_src.result = st(departure_platform="9", departure_platform_changed=True)
    await env.poll(t + 10 * MIN)
    await env.poll(t + 20 * MIN)
    assert len(await env.notes("platform_change")) == 2
    env.db_src.result = st(departure_platform="4", departure_platform_changed=True)
    await env.poll(t + 30 * MIN)
    assert len(await env.notes("platform_change")) == 4


async def test_missed_connection_with_two_bookings(env: Env) -> None:
    await env.setup()
    nxt = await env.booking(
        type="train",
        starts_at=ARR + 20 * MIN,
        ends_at=ARR + timedelta(hours=2),
        details={"train_number": "RE 9"},
    )
    t = DEP - timedelta(hours=1)
    # arrival 15 min late: 20 min connection minus 15 = 5 < MIN_TRANSFER_MINUTES
    assert MIN_TRANSFER_MINUTES > 5
    env.db_src.result = delayed(15)
    await env.poll(t)
    risk = await env.notes("connection_at_risk")
    assert len(risk) == 2
    assert risk[0].payload["label"] == "RE 9"
    assert risk[0].payload["expires_at"] == (ARR + 15 * MIN).isoformat()
    assert risk[0].payload["url"] == f"/trips/{env.trip.id}/bookings/{nxt.id}"
    await env.poll(t + 10 * MIN)
    assert len(await env.notes("connection_at_risk")) == 2  # once per change


async def test_connection_not_at_risk_when_enough_slack(env: Env) -> None:
    await env.setup()
    await env.booking(
        type="activity",
        details={},
        starts_at=ARR + timedelta(hours=2),
        ends_at=ARR + timedelta(hours=3),
    )
    env.db_src.result = delayed(30)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []
    assert len(await env.notes("transport_delay")) == 2


async def test_booking_before_arrival_is_not_a_connection(env: Env) -> None:
    await env.setup()
    await env.booking(type="activity", details={}, starts_at=DEP - timedelta(hours=3), ends_at=None)
    env.db_src.result = delayed(60)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []


async def test_on_time_first_poll_with_short_transfer_sends_nothing(env: Env) -> None:
    await env.setup()
    await env.booking(
        type="train",
        starts_at=ARR + 8 * MIN,
        ends_at=ARR + timedelta(hours=2),
        details={"train_number": "RE 9"},
    )
    env.db_src.result = st()
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []


async def test_delay_that_eats_a_transfer_alerts_once_after_an_on_time_poll(env: Env) -> None:
    await env.setup()
    await env.booking(
        type="train",
        starts_at=ARR + 20 * MIN,
        ends_at=ARR + timedelta(hours=2),
        details={"train_number": "RE 9"},
    )
    t = DEP - timedelta(hours=1)
    env.db_src.result = st()
    await env.poll(t)
    assert await env.notes("connection_at_risk") == []
    env.db_src.result = delayed(15)
    await env.poll(t + 10 * MIN)
    assert len(await env.notes("connection_at_risk")) == 2
    await env.poll(t + 20 * MIN)
    assert len(await env.notes("connection_at_risk")) == 2


async def test_following_accommodation_booking_is_never_a_connection(env: Env) -> None:
    await env.setup()
    await env.booking(
        type="accommodation",
        provider="Booking.com",
        details={},
        starts_at=ARR + 5 * MIN,
        ends_at=ARR + timedelta(days=2),
    )
    env.db_src.result = delayed(30)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []


async def test_on_time_first_poll_with_short_gap_to_planned_stop_sends_nothing(env: Env) -> None:
    await env.setup()
    await _plan_stop(env, time(13, 5))  # ARR is 13:00 Berlin
    env.db_src.result = st()
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []


async def _plan_stop(env: Env, planned: time | None, position: int = 0) -> Stop:
    """A stop on the trip's first day (2026-11-14, Berlin time), at its own place."""
    async with env.maker() as s:
        trip = await s.get(Trip, env.trip.id)
        assert trip is not None
        trip.start_date = DEP.date()
        stop_place = Place(
            name="Museum", location=(13.4, 52.5), country_code="DE", timezone="Europe/Berlin"
        )
        s.add(stop_place)
        day = Day(trip_id=env.trip.id, position=position)
        s.add(day)
        await s.flush()
        stop = Stop(day_id=day.id, position=0, place_id=stop_place.id, planned_arrival=planned)
        s.add(stop)
        await s.commit()
        env.places.append(stop_place)
        return stop


async def test_delay_past_next_planned_stop_is_at_risk(env: Env) -> None:
    await env.setup()
    # ARR is 13:00 Berlin; a stop at 13:20 is reachable on time (10 min transfer) but not 15 late
    await _plan_stop(env, time(13, 20))
    t = DEP - timedelta(hours=1)
    env.db_src.result = delayed(15)
    await env.poll(t)
    risk = await env.notes("connection_at_risk")
    assert len(risk) == 2
    assert risk[0].payload["label"] == "Museum"
    await env.poll(t + 10 * MIN)
    assert len(await env.notes("connection_at_risk")) == 2  # once per change


async def test_stop_with_slack_is_not_at_risk(env: Env) -> None:
    await env.setup()
    await _plan_stop(env, time(13, 40))
    env.db_src.result = delayed(15)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []


async def test_stop_without_planned_time_is_ignored(env: Env) -> None:
    await env.setup()
    await _plan_stop(env, None)
    env.db_src.result = delayed(60)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []


async def test_stop_on_another_day_is_ignored(env: Env) -> None:
    await env.setup()
    await _plan_stop(env, time(13, 20), position=1)
    env.db_src.result = delayed(15)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.notes("connection_at_risk") == []


# ---- transaction ----


async def test_failing_booking_rolls_back_only_itself(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    a = await env.setup()
    b = await env.booking(details={"train_number": "IC 100"})
    env.db_src.result = delayed(20)
    real = notifications_service.create_notification

    def flaky(session, user_id, kind, trip_id, payload):  # type: ignore[no-untyped-def]
        if payload["label"] == "IC 100":
            raise RuntimeError("boom")
        return real(session, user_id, kind, trip_id, payload)

    monkeypatch.setattr("rumbo.bookings.transport_status.create_notification", flaky)
    assert await env.poll(DEP - timedelta(hours=1)) == 1
    assert await env.row(a) is not None
    assert await env.row(b) is None
    notes = await env.notes()
    assert {n.payload["label"] for n in notes} == {"ICE 578"}


async def test_failure_rolls_back_row_and_notification(
    env: Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    b = await env.setup()
    env.db_src.result = delayed(20)

    def boom(*a: object, **k: object) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr("rumbo.bookings.transport_status.create_notification", boom)
    await env.poll(DEP - timedelta(hours=1))
    assert await env.row(b) is None
    assert await env.notes() == []
    monkeypatch.undo()
    # Next run retries and succeeds.
    await env.poll(DEP - timedelta(minutes=55))
    assert await env.row(b) is not None
    assert len(await env.notes("transport_delay")) == 2


# ---- deleted trips ----


async def _soft_delete_trip(env: Env) -> None:
    async with env.maker() as s:
        trip = await s.get(Trip, env.trip.id)
        assert trip is not None
        trip.deleted_at = DEP - timedelta(days=1)
        await s.commit()


async def test_soft_deleted_trip_is_not_polled_and_notifies_nobody(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = delayed(20)
    await _soft_delete_trip(env)
    assert await env.poll(DEP - timedelta(hours=1)) == 0
    assert env.db_src.queries == [] and env.sbb_src.queries == []
    assert await env.row(b) is None
    assert await env.notes() == []


async def test_trip_deleted_after_the_candidate_read_writes_nothing(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = delayed(20)
    original_fetch = env.db_src.fetch

    async def fetch_then_delete(query):  # type: ignore[no-untyped-def]
        # The trip is deleted while the provider call is in flight (after the candidate read).
        result = await original_fetch(query)
        await _soft_delete_trip(env)
        return result

    env.db_src.fetch = fetch_then_delete  # type: ignore[method-assign]
    assert await env.poll(DEP - timedelta(hours=1)) == 0
    assert len(env.db_src.queries) == 1
    assert await env.row(b) is None
    assert await env.notes() == []


# ---- reset when the train, time or places change (rumbo-vsk.23) ----


async def _edit(env: Env, booking: Booking, **fields: object) -> None:
    async with env.maker() as s:
        trip = await s.get(Trip, env.trip.id)
        user = await s.get(User, env.members[0].id)
        assert trip is not None and user is not None
        await update_booking(
            s,
            TripAccess(trip, user, "owner"),
            booking.id,
            BookingUpdate(**fields),  # type: ignore[arg-type]
        )


NEXT_DEP = DEP + timedelta(days=1)


async def test_moving_an_arrived_booking_resets_the_row_and_the_next_poll_fetches_the_new_train(
    env: Env,
) -> None:
    b = await env.setup()
    env.db_src.result = delayed(15)
    await env.poll(DEP - timedelta(hours=1))
    env.db_src.result = st("arrived")
    await env.poll(ARR + 1 * MIN)
    old = await env.row(b)
    assert old is not None and old.status == "arrived" and old.notified_delay_minutes is None
    old_version = old.version

    await _edit(env, b, starts_at=NEXT_DEP, ends_at=NEXT_DEP + timedelta(hours=2))
    gone = await env.row(b)
    assert gone is not None and gone.deleted_at is not None and gone.version == old_version + 1

    env.db_src.queries.clear()
    env.db_src.result = st(
        "on_time",
        scheduled_departure=NEXT_DEP,
        expected_departure=NEXT_DEP,
        scheduled_arrival=NEXT_DEP + timedelta(hours=2),
        expected_arrival=NEXT_DEP + timedelta(hours=2),
    )
    assert await env.poll(NEXT_DEP - timedelta(hours=1)) == 1
    assert [q.scheduled_departure for q in env.db_src.queries] == [NEXT_DEP]
    row = await env.row(b)
    assert row is not None and row.id == old.id and row.deleted_at is None
    assert (row.status, row.service_date) == ("on_time", NEXT_DEP.date())
    assert row.version > gone.version


async def test_revived_row_announces_the_new_trains_cancellation_again(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = st("cancelled")
    await env.poll(DEP - timedelta(hours=1))
    assert len(await env.notes("transport_cancelled")) == 2
    await _edit(env, b, details={"train_number": "ICE 580"})
    row = await env.row(b)
    assert row is not None and row.deleted_at is not None
    await env.poll(DEP - timedelta(minutes=50))
    row = await env.row(b)
    assert row is not None and row.deleted_at is None
    assert (row.carrier_code, row.service_number) == ("ICE", "580")
    assert env.db_src.queries[-1].train_number == "ICE 580"
    assert len(await env.notes("transport_cancelled")) == 4


@pytest.mark.parametrize("field", ["start_place_id", "end_place_id"])
async def test_changing_a_place_resets_the_row(env: Env, field: str) -> None:
    b = await env.setup()
    await env.poll(DEP - timedelta(hours=1))
    other = await env.place("Basel SBB", "DE", "Europe/Berlin")
    async with env.maker() as s:
        await s.execute(
            update(Place).where(Place.id == other.id).values(external_ref=f"test:{other.id}")
        )
        await s.commit()
    await _edit(env, b, **{field: other.id})
    row = await env.row(b)
    assert row is not None and row.deleted_at is not None


async def test_unrelated_edit_keeps_the_row(env: Env) -> None:
    b = await env.setup()
    await env.poll(DEP - timedelta(hours=1))
    before = await env.row(b)
    assert before is not None
    await _edit(
        env,
        b,
        provider="DB",
        price_minor=2500,
        currency="EUR",
        starts_at=DEP,
        details={"train_number": "ICE 578", "seat": "12A"},
    )
    after = await env.row(b)
    assert after is not None and after.deleted_at is None and after.version == before.version


async def test_reminders_are_created_for_the_new_train_after_a_cancelled_one(env: Env) -> None:
    b = await env.setup()
    env.db_src.result = st("cancelled")
    await env.poll(DEP - timedelta(hours=1))
    leave = NEXT_DEP - timedelta(minutes=30)
    await create_due_reminders(env.maker, leave)
    assert await env.notes("time_to_leave") == []  # still the cancelled train's row

    await _edit(env, b, starts_at=NEXT_DEP, ends_at=NEXT_DEP + timedelta(hours=2))
    assert await create_due_reminders(env.maker, leave) > 0
    assert len(await env.notes("time_to_leave")) == 2  # both members


@pytest.mark.parametrize("change", ["train", "time"])
async def test_booking_edited_during_the_fetch_writes_and_notifies_nothing(
    env: Env, change: str
) -> None:
    b = await env.setup()
    env.db_src.result = delayed(20)
    original_fetch = env.db_src.fetch

    async def fetch_then_edit(query):  # type: ignore[no-untyped-def]
        # The user edits the booking while the provider call is in flight (old train's answer).
        result = await original_fetch(query)
        if change == "train":
            await _edit(env, b, details={"train_number": "ICE 580"})
        else:
            await _edit(env, b, starts_at=NEXT_DEP, ends_at=NEXT_DEP + timedelta(hours=2))
        return result

    env.db_src.fetch = fetch_then_edit  # type: ignore[method-assign]
    assert await env.poll(DEP - timedelta(hours=1)) == 0
    assert await env.row(b) is None
    assert await env.notes() == []


async def test_arrival_only_platform_change_sends_no_departure_alert(env: Env) -> None:
    await env.setup()
    t = DEP - timedelta(hours=1)
    env.db_src.result = st(platform_changed=True)  # arrival side changed, departure as planned
    await env.poll(t)
    assert await env.notes("platform_change") == []


async def test_arrival_only_platform_change_when_departure_platform_becomes_known(
    env: Env,
) -> None:
    await env.setup()
    t = DEP - timedelta(hours=1)
    env.db_src.result = st(departure_platform=None)
    await env.poll(t)
    env.db_src.result = st(platform_changed=True)  # departure platform now known, as planned
    await env.poll(t + 10 * MIN)
    assert await env.notes("platform_change") == []


async def test_changed_departure_platform_on_first_poll_alerts_once(env: Env) -> None:
    await env.setup()
    t = DEP - timedelta(hours=1)
    env.db_src.result = st(
        departure_platform="9", platform_changed=True, departure_platform_changed=True
    )
    await env.poll(t)
    await env.poll(t + 10 * MIN)
    assert len(await env.notes("platform_change")) == 2  # two members, one alert each
