import asyncio
import logging
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, Literal

import pytest
from pydantic import SecretStr
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.ext.asyncio import (
    AsyncConnection,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from rumbo.auth.models import User
from rumbo.calendar_sync import accounts, links, service
from rumbo.calendar_sync.models import CalendarAccount, CalendarEventMap, TripCalendarLink
from rumbo.calendar_sync.push import link_lock, push_calendars
from rumbo.integrations.calendar.base import (
    AuthRevoked,
    CalendarError,
    CalendarEvent,
    ChangeSet,
    Forbidden,
    RateLimited,
)
from rumbo.integrations.calendar.fake import FakeCalendarProvider
from rumbo.integrations.calendar.google import GoogleTokens
from rumbo.trips.models import Day, Place, Stop, Trip, TripMember
from tests.calendar_sync.conftest import FakeProviders

Maker = async_sessionmaker[AsyncSession]
TITLE = "Calendar Push Trip"
CAL = "me@example.com"
PLACE_NAME = "inb-calpush-Secret Cafe"
Flavor = Literal["google", "caldav"]


@pytest.fixture(autouse=True)
async def _cleanup(maker: Maker) -> AsyncIterator[None]:
    yield
    async with maker() as s:
        await s.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        await s.execute(delete(Trip).where(Trip.title == TITLE))
        await s.execute(delete(Place).where(Place.name.like("inb-calpush-%")))
        await s.commit()


class SlowCreate(FakeCalendarProvider):
    """Yields while creating, so two unlocked runs would interleave."""

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        await asyncio.sleep(0.05)
        return await super().create_event(calendar_id, event)


class WatchedCalendar(FakeCalendarProvider):
    """Asserts on every provider call that the job holds no database transaction and no lock on
    its link row (a `FOR UPDATE NOWAIT` from another session succeeds)."""

    maker: Maker
    link_id: uuid.UUID
    checks = 0

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        # Violations are recorded, never raised inside the job, so a failing run cannot leave
        # a session or transaction behind; the test asserts `violations == []`.
        self.violations: list[str] = []

    async def check(self) -> None:
        try:
            async with self.maker() as s:
                await s.execute(text("SET LOCAL lock_timeout = '1s'"))
                open_txns = await s.scalar(
                    text(
                        "SELECT count(*) FROM pg_stat_activity WHERE datname = "
                        "current_database() AND pid <> pg_backend_pid() "
                        "AND state LIKE 'idle in transaction%'"
                    )
                )
                if open_txns:
                    self.violations.append("a transaction is open during a provider call")
                await s.execute(
                    select(TripCalendarLink.id)
                    .where(TripCalendarLink.id == self.link_id)
                    .with_for_update(nowait=True)
                )
        except Exception as exc:
            self.violations.append(f"link row is locked: {type(exc).__name__}")
        self.checks += 1

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        await self.check()
        return await super().create_event(calendar_id, event)

    async def update_event(
        self, calendar_id: str, remote_id: str, event: CalendarEvent, etag: str | None
    ) -> CalendarEvent:
        await self.check()
        return await super().update_event(calendar_id, remote_id, event, etag)

    async def delete_event(self, calendar_id: str, remote_id: str, etag: str | None = None) -> None:
        await self.check()
        await super().delete_event(calendar_id, remote_id, etag)

    async def find_by_rumbo_id(self, calendar_id: str, rumbo_id: str) -> CalendarEvent | None:
        await self.check()
        return await super().find_by_rumbo_id(calendar_id, rumbo_id)

    async def list_changes(self, calendar_id: str, sync_token: str | None) -> ChangeSet:
        await self.check()
        return await super().list_changes(calendar_id, sync_token)


class GatedCreate(FakeCalendarProvider):
    """The first create waits until the test lets it go."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.entered = asyncio.Event()
        self.release = asyncio.Event()

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        self.entered.set()
        await self.release.wait()
        return await super().create_event(calendar_id, event)


def watch(world: World) -> WatchedCalendar:
    watched = WatchedCalendar(world.cal.calendars, flavor=world.flavor)
    watched.maker, watched.link_id = world.maker, world.link_id
    world.providers.calendar = watched
    return watched


class World:
    def __init__(self, maker: Maker, flavor: Flavor) -> None:
        self.maker = maker
        self.flavor = flavor
        self.providers = FakeProviders(flavor=flavor)
        self.now = datetime.now(UTC)
        self.trip_id: uuid.UUID
        self.user_id: uuid.UUID
        self.account_id: uuid.UUID
        self.link_id: uuid.UUID
        self.place_id: uuid.UUID

    @property
    def cal(self) -> FakeCalendarProvider:
        return self.providers.calendar

    async def add(self, *objs: Any) -> None:
        async with self.maker() as s:
            s.add_all(objs)
            await s.commit()

    async def setup(self) -> None:
        user = User(email=f"inb-calpush-{uuid.uuid4().hex[:8]}@example.com")
        trip = Trip(title=TITLE, travel_style="city_trip", start_date=date(2026, 6, 10))
        place = Place(
            name=PLACE_NAME, location=(0.0, 0.0), country_code="PT", timezone="Europe/Lisbon"
        )
        await self.add(user, trip, place)
        self.user_id, self.trip_id, self.place_id = user.id, trip.id, place.id
        await self.add(TripMember(trip_id=trip.id, user_id=user.id, role="editor"))
        if self.flavor == "google":
            creds = accounts.encrypt_google_tokens(
                GoogleTokens(
                    access_token="access-secret",  # noqa: S106
                    refresh_token="refresh-secret",  # noqa: S106
                    expires_at=self.now + timedelta(hours=1),
                    scope="x",
                )
            )
            account = CalendarAccount(
                user_id=user.id, provider="google", credentials_encrypted=creds, hint="h"
            )
        else:
            creds = accounts.encrypt_caldav_credentials("u", SecretStr("pw-secret"))
            account = CalendarAccount(
                user_id=user.id,
                provider="caldav",
                credentials_encrypted=creds,
                hint="h",
                caldav_url="https://dav.example.com/",
            )
        await self.add(account)
        self.account_id = account.id
        link = TripCalendarLink(
            trip_id=trip.id, user_id=user.id, account_id=account.id, calendar_id=CAL
        )
        await self.add(link)
        self.link_id = link.id

    async def day(self, position: int) -> Day:
        d = Day(trip_id=self.trip_id, position=position)
        await self.add(d)
        return d

    async def stop(self, day: Day, arrival: time = time(10, 0)) -> Stop:
        s = Stop(day_id=day.id, place_id=self.place_id, position=1, planned_arrival=arrival)
        await self.add(s)
        return s

    async def edit(self, model: type[Any], id_: uuid.UUID, **values: Any) -> None:
        async with self.maker() as s:
            obj = await s.get(model, id_)
            for k, v in values.items():
                setattr(obj, k, v)
            await s.commit()

    async def push(self, at: datetime | None = None, *, limit: int = 30) -> int:
        return await push_calendars(self.maker, at or self.now, self.providers, limit)  # type: ignore[arg-type]

    async def rows(self) -> list[CalendarEventMap]:
        async with self.maker() as s:
            return list(
                (
                    await s.scalars(
                        select(CalendarEventMap)
                        .where(CalendarEventMap.link_id == self.link_id)
                        .order_by(CalendarEventMap.rumbo_id)
                    )
                ).all()
            )

    async def account(self) -> CalendarAccount | None:
        async with self.maker() as s:
            return await s.get(CalendarAccount, self.account_id)

    async def link(self) -> TripCalendarLink | None:
        async with self.maker() as s:
            return await s.get(TripCalendarLink, self.link_id)


@pytest.fixture(params=["google", "caldav"])
async def world(request: pytest.FixtureRequest, maker: Maker) -> World:
    w = World(maker, request.param)
    await w.setup()
    return w


@pytest.fixture
async def trip(world: World) -> tuple[Day, Day, Stop]:
    d1, d2 = await world.day(1), await world.day(2)
    return d1, d2, await world.stop(d1)


async def test_enabling_a_link_creates_exactly_the_mapped_events(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    d1, d2, stop = trip
    assert await world.push() == 3
    assert world.cal.call_count("create_event") == 3
    rows = await world.rows()
    assert sorted(r.rumbo_id for r in rows) == sorted(
        [f"day:{d1.id}", f"day:{d2.id}", f"stop:{stop.id}"]
    )
    assert len(world.cal.events(CAL)) == 3
    assert {e.remote_id for e in world.cal.events(CAL)} == {r.remote_id for r in rows}
    assert all(r.remote_etag and r.content_hash and r.pushed_version for r in rows)
    stop_row = next(r for r in rows if r.subject_kind == "stop")
    assert stop_row.pushed_start is not None and stop_row.pushed_tz == "Europe/Lisbon"
    link = await world.link()
    assert link is not None and link.last_pushed_at is not None


async def test_a_second_run_makes_no_calls(world: World, trip: tuple[Day, Day, Stop]) -> None:
    await world.push()
    before = len(world.cal.calls)
    assert await world.push() == 0
    assert world.cal.calls[before:] == []


async def test_changing_a_stop_time_updates_exactly_that_event(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    *_, stop = trip
    await world.push()
    remote = next(r.remote_id for r in await world.rows() if r.subject_id == stop.id)
    before = len(world.cal.calls)
    await world.edit(Stop, stop.id, planned_arrival=time(11, 30))
    assert await world.push() == 1
    assert world.cal.calls[before:] == [("update_event", CAL, remote)]
    row = next(r for r in await world.rows() if r.subject_id == stop.id)
    assert row.pushed_version == 2


async def test_deleting_a_stop_deletes_its_event_and_leaves_no_pending_item(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    *_, stop = trip
    await world.push()
    await world.edit(Stop, stop.id, deleted_at=datetime.now(UTC))
    await world.push()
    assert world.cal.call_count("delete_event") == 1
    assert len(world.cal.events(CAL)) == 2
    rows = await world.rows()
    assert len(rows) == 2 and all(r.state == "synced" for r in rows)


async def test_moving_the_trip_dates_updates_events_without_duplicating(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    await world.push()
    creates = world.cal.call_count("create_event")
    await world.edit(Trip, world.trip_id, start_date=date(2026, 6, 12))
    await world.push()
    assert world.cal.call_count("create_event") == creates
    assert world.cal.call_count("update_event") == 3
    assert len(world.cal.events(CAL)) == 3 and len(await world.rows()) == 3
    starts = {e.rumbo_id: e.start for e in world.cal.events(CAL)}
    assert date(2026, 6, 12) in starts.values() or any(
        isinstance(v, datetime) and v.date() == date(2026, 6, 12) for v in starts.values()
    )


async def test_a_remote_edit_is_overwritten_on_a_stale_etag(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    *_, stop = trip
    await world.push()
    remote = next(r.remote_id for r in await world.rows() if r.subject_id == stop.id)
    assert remote is not None
    world.cal.move_event(
        CAL, remote, datetime(2026, 6, 10, 15, tzinfo=UTC), datetime(2026, 6, 10, 16, tzinfo=UTC)
    )
    await world.edit(Stop, stop.id, planned_arrival=time(11, 0))
    await world.push()
    event = await world.cal.get_event(CAL, remote)
    assert event.start.hour == 11  # type: ignore[union-attr]


async def test_disabling_a_link_deletes_only_rumbo_events_then_the_link(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    await world.push()
    foreign = world.cal.add_foreign_event(
        CAL, CalendarEvent(title="Dentist", start=date(2026, 6, 10), end=date(2026, 6, 11))
    )
    async with world.maker() as s:
        await links.disable(s, world.trip_id, world.user_id)
    await world.push()
    assert [e.title for e in world.cal.events(CAL)] == ["Dentist"]
    assert world.cal.events(CAL)[0].remote_id == foreign.remote_id
    assert await world.link() is None and await world.rows() == []
    assert await world.account() is not None


async def test_cleanup_also_works_for_a_soft_deleted_trip(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    await world.push()
    async with world.maker() as s:
        await s.execute(update(Trip).where(Trip.id == world.trip_id).values(deleted_at=func.now()))
        await links.mark_removing(s, world.trip_id)
        await s.commit()
    await world.push()
    assert world.cal.events(CAL) == []
    assert await world.link() is None


async def test_disconnecting_the_account_deletes_events_links_and_the_account(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    await world.push()
    foreign = world.cal.add_foreign_event(
        CAL, CalendarEvent(title="Dentist", start=date(2026, 6, 10), end=date(2026, 6, 11))
    )
    async with world.maker() as s:
        await service.disconnect(s, world.user_id)
    acc = await world.account()
    assert acc is not None and acc.status == "disconnecting"
    await world.push()
    assert [e.remote_id for e in world.cal.events(CAL)] == [foreign.remote_id]
    assert await world.link() is None and await world.account() is None


async def test_a_disconnecting_account_that_cannot_authenticate_is_dropped_after_a_day(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    await world.push()
    async with world.maker() as s:
        await service.disconnect(s, world.user_id)
    world.cal.fail_next(AuthRevoked())
    await world.push()
    acc = await world.account()
    assert acc is not None and acc.status == "disconnecting"
    async with world.maker() as s:
        await s.execute(
            update(CalendarAccount)
            .where(CalendarAccount.id == world.account_id)
            .values(updated_at=world.now - timedelta(hours=25), next_allowed_at=None)
        )
        await s.commit()
    world.cal.fail_next(AuthRevoked())
    await world.push()
    assert await world.account() is None and await world.link() is None


async def test_two_concurrent_runs_create_each_event_once(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    world.providers.calendar = SlowCreate(world.cal.calendars, flavor=world.flavor)
    await asyncio.gather(world.push(), world.push())
    assert world.cal.call_count("create_event") == 3
    assert len(world.cal.events(CAL)) == 3 and len(await world.rows()) == 3


async def test_a_rate_limit_defers_the_link_and_the_next_allowed_run_completes(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    world.cal.fail_next(RateLimited(30), method="create_event")
    await world.push()
    acc = await world.account()
    assert acc is not None and acc.next_allowed_at is not None
    assert acc.next_allowed_at >= world.now + timedelta(seconds=29)
    assert world.cal.events(CAL) == []
    link = await world.link()
    assert link is not None and link.last_pushed_at is None
    before = len(world.cal.calls)
    await world.push(world.now + timedelta(seconds=10))  # still backing off
    assert len(world.cal.calls) == before
    await world.push(world.now + timedelta(seconds=31))
    assert len(world.cal.events(CAL)) == 3
    acc = await world.account()
    assert acc is not None and acc.next_allowed_at is None and acc.failure_count == 0


async def test_the_per_account_limit_spreads_work_over_runs_without_dropping_any(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    assert await world.push(limit=2) < 3
    assert len(world.cal.events(CAL)) < 3
    for _ in range(4):  # a Google create also spends a call on the lookup
        await world.push(limit=2)
    assert len(world.cal.events(CAL)) == 3 and len(await world.rows()) == 3
    assert world.cal.call_count("create_event") == 3


async def test_auth_revoked_marks_the_account_and_stops_pushing(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    world.cal.fail_next(AuthRevoked())
    await world.push()
    acc = await world.account()
    assert acc is not None and acc.status == "reconnect_needed"
    before = len(world.cal.calls)
    await world.edit(Trip, world.trip_id, start_date=date(2026, 6, 11))
    await world.push()
    assert len(world.cal.calls) == before


async def test_another_provider_error_defers_the_link_and_is_retried(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    world.cal.fail_next(CalendarError("boom"), method="create_event")
    await world.push()
    await world.push(world.now + timedelta(seconds=61))  # after the back-off
    assert len(world.cal.events(CAL)) == 3


async def test_a_deleted_calendar_does_not_stop_the_other_links_of_the_account(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    """Links are pushed in id order: a gone calendar with a lower id must not starve the rest."""
    other = Trip(title=TITLE, travel_style="city_trip", start_date=date(2026, 7, 1))
    await world.add(other)
    await world.add(TripMember(trip_id=other.id, user_id=world.user_id, role="editor"))
    await world.add(Day(trip_id=other.id, position=1))
    await world.add(
        TripCalendarLink(
            id=uuid.UUID(int=1),
            trip_id=other.id,
            user_id=world.user_id,
            account_id=world.account_id,
            calendar_id="deleted@example.com",
        )
    )
    await world.push()
    assert len(world.cal.events(CAL)) == 3
    assert len(await world.rows()) == 3


async def test_a_pending_removal_row_is_left_alone_while_its_subject_exists(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    *_, stop = trip
    await world.push()
    async with world.maker() as s:
        await s.execute(
            update(CalendarEventMap)
            .where(CalendarEventMap.subject_id == stop.id)
            .values(state="pending_removal")
        )
        await s.commit()
    await world.edit(Stop, stop.id, planned_arrival=time(12, 0))
    before = len(world.cal.calls)
    await world.push()
    assert world.cal.calls[before:] == []
    row = next(r for r in await world.rows() if r.subject_id == stop.id)
    assert row.state == "pending_removal"


async def test_a_forced_overwrite_marker_rewrites_the_event(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    *_, stop = trip
    await world.push()
    async with world.maker() as s:
        await s.execute(
            update(CalendarEventMap)
            .where(CalendarEventMap.subject_id == stop.id)
            .values(content_hash="")
        )
        await s.execute(
            update(TripCalendarLink)
            .where(TripCalendarLink.id == world.link_id)
            .values(last_pushed_at=None)
        )
        await s.commit()
    await world.push()
    assert world.cal.call_count("update_event") == 1


async def test_push_logs_contain_no_secrets_or_event_text(
    world: World, trip: tuple[Day, Day, Stop], caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    world.cal.fail_next(RateLimited(5), method="create_event")
    await world.push()
    await world.push(world.now + timedelta(seconds=10))
    await world.edit(Stop, trip[2].id, deleted_at=datetime.now(UTC))
    await world.push(world.now + timedelta(seconds=20))
    text_ = caplog.text
    for secret in ("access-secret", "refresh-secret", "pw-secret", PLACE_NAME, "Day 1"):
        assert secret not in text_


async def test_provider_calls_run_with_no_open_transaction_and_no_link_lock(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    watched = watch(world)
    await asyncio.wait_for(world.push(), 30)  # creates
    await world.edit(Stop, trip[2].id, planned_arrival=time(11, 30))
    await asyncio.wait_for(world.push(), 30)  # updates
    await world.edit(Stop, trip[2].id, deleted_at=datetime.now(UTC))
    await asyncio.wait_for(world.push(), 30)  # deletes
    async with world.maker() as s:
        await links.disable(s, world.trip_id, world.user_id)
    await asyncio.wait_for(world.push(), 30)  # removes the link
    assert watched.violations == []
    assert watched.checks >= 7
    assert await world.link() is None


async def test_disabling_a_link_does_not_wait_for_a_running_push_and_its_events_are_removed(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    gated = GatedCreate(world.cal.calendars, flavor=world.flavor)
    world.providers.calendar = gated
    running = asyncio.create_task(world.push())
    try:
        await asyncio.wait_for(gated.entered.wait(), 10)
        async with world.maker() as s:
            await asyncio.wait_for(links.disable(s, world.trip_id, world.user_id), 5)
    finally:  # never leave the push waiting: fixture teardown would hang on its locks
        gated.release.set()
        try:
            await asyncio.wait_for(running, 10)
        except TimeoutError:
            running.cancel()
    link = await world.link()
    assert link is not None and link.status == "removing"
    assert len(gated.events(CAL)) == 1  # created while the link was being disabled
    assert len(await world.rows()) == 1
    await asyncio.wait_for(world.push(), 30)
    assert gated.events(CAL) == []
    assert await world.link() is None and await world.rows() == []


async def test_a_cancelled_acquire_does_not_leave_the_lock_on_a_pooled_connection(
    maker: Maker, database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    link_id = uuid.uuid4()
    engine = create_async_engine(database_url, pool_size=1)  # the connection is reused
    pooled = async_sessionmaker(engine, expire_on_commit=False)
    real_execute = AsyncConnection.execute

    async def cancel_after_grant(self: AsyncConnection, statement: Any, *args: Any, **kw: Any):  # type: ignore[no-untyped-def]
        result = await real_execute(self, statement, *args, **kw)
        if "pg_try_advisory_lock" in str(statement):
            raise asyncio.CancelledError  # the server granted the lock, the answer is lost
        return result

    try:
        monkeypatch.setattr(AsyncConnection, "execute", cancel_after_grant)
        with pytest.raises(asyncio.CancelledError):
            async with link_lock(pooled, link_id):
                pass
        monkeypatch.undo()
        async with asyncio.timeout(10), link_lock(maker, link_id) as got:  # another connection
            assert got is True
    finally:
        await engine.dispose()


class RefreshingFailingDelete(FakeCalendarProvider):
    """Every delete refreshes the Google token first, then fails with a plain provider error."""

    on_tokens: Any = None

    async def delete_event(self, calendar_id: str, remote_id: str, etag: str | None = None) -> None:
        assert self.on_tokens is not None
        await self.on_tokens(
            GoogleTokens(
                access_token=f"access-{uuid.uuid4().hex}",
                refresh_token="refresh-secret",  # noqa: S106
                expires_at=datetime.now(UTC) + timedelta(hours=1),
                scope="x",
            )
        )
        raise CalendarError("forbidden")


async def test_token_refreshes_do_not_restart_the_disconnect_cleanup_limit(
    maker: Maker,
) -> None:
    world = World(maker, "google")
    await world.setup()
    await world.day(1)
    await asyncio.wait_for(world.push(), 20)
    async with world.maker() as s:
        await service.disconnect(s, world.user_id)
    failing = RefreshingFailingDelete(world.cal.calendars, flavor="google")
    world.providers.calendar = failing
    orig_google = world.providers.google

    def google(tokens: GoogleTokens, on_tokens: Any = None) -> Any:
        failing.on_tokens = on_tokens
        return orig_google(tokens, on_tokens)

    world.providers.google = google  # type: ignore[method-assign]
    async with world.maker() as s:
        before = (await s.get(CalendarAccount, world.account_id)).credentials_encrypted  # type: ignore[union-attr]
    # Disconnected 23 h ago: a failing run keeps the account and stores the refreshed token.
    async with world.maker() as s:
        await s.execute(
            update(CalendarAccount)
            .where(CalendarAccount.id == world.account_id)
            .values(updated_at=world.now - timedelta(hours=23))
        )
        await s.commit()
    await asyncio.wait_for(world.push(), 20)
    acc = await world.account()
    assert acc is not None and acc.status == "disconnecting"
    assert acc.credentials_encrypted != before  # the refreshed token is stored
    assert acc.updated_at == world.now - timedelta(hours=23)  # the refresh did not touch it
    stored = accounts._decrypt(acc)["access_token"]
    assert stored != "access-secret"
    # The next run still inside the grace period builds the provider from the stored token.
    world.providers.last_tokens = None
    await asyncio.wait_for(world.push(world.now + timedelta(minutes=30)), 20)
    assert world.providers.last_tokens is not None
    assert world.providers.last_tokens.access_token == stored  # the next run used the stored token
    # Later the 24 h are over: the account goes although deletes keep failing.
    await asyncio.wait_for(world.push(world.now + timedelta(hours=2, minutes=1)), 20)
    assert await world.account() is None and await world.link() is None


# -- stored errors and back-off (rumbo-ij7w.4) -----------------------------------------------

BOUND = 30


class Rejecting(FakeCalendarProvider):
    """The provider refuses creating events whose id starts with `prefix` ('' = all)."""

    prefix = ""

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        if (event.rumbo_id or "").startswith(self.prefix):
            self.calls.append(("create_event", calendar_id, event.rumbo_id or ""))
            raise CalendarError("refused")
        return await super().create_event(calendar_id, event)


class ReadOnly(Rejecting):
    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        self.calls.append(("create_event", calendar_id, event.rumbo_id or ""))
        raise Forbidden("read-only")


class MixedRefusals(Rejecting):
    """403 for days, a plain refusal for everything else."""

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        self.calls.append(("create_event", calendar_id, event.rumbo_id or ""))
        if (event.rumbo_id or "").startswith("day:"):
            raise Forbidden("not the organizer")
        raise CalendarError("refused")


def reject(world: World, prefix: str = "") -> Rejecting:
    cal = Rejecting(world.cal.calendars, flavor=world.flavor)
    cal.prefix = prefix
    world.providers.calendar = cal
    return cal


async def push_bounded(world: World, at: datetime | None = None) -> int:
    return await asyncio.wait_for(world.push(at), BOUND)


async def test_a_gone_calendar_gets_a_stored_error_and_a_growing_back_off(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    await world.edit(TripCalendarLink, world.link_id, calendar_id="deleted@example.com")
    await push_bounded(world)
    link = await world.link()
    assert link is not None and link.error_code == "calendar_gone" and link.failure_count == 1
    assert link.next_allowed_at is not None
    first_wait = link.next_allowed_at - world.now
    before = len(world.cal.calls)
    await push_bounded(world, world.now + timedelta(seconds=10))  # still backing off
    assert len(world.cal.calls) == before
    await push_bounded(world, world.now + first_wait + timedelta(seconds=1))
    assert len(world.cal.calls) > before
    link = await world.link()
    assert link is not None and link.failure_count == 2 and link.next_allowed_at is not None
    assert link.next_allowed_at - (world.now + first_wait + timedelta(seconds=1)) > first_wait


async def test_a_provider_that_refuses_writes_gets_a_stored_error_and_is_not_called_again(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    cal = reject(world)
    await push_bounded(world)
    link = await world.link()
    assert link is not None and link.error_code == "provider_error" and link.failure_count == 1
    assert link.last_pushed_at is None and link.next_allowed_at is not None
    before = len(cal.calls)
    await push_bounded(world, world.now + timedelta(seconds=10))
    assert len(cal.calls) == before
    again = world.now + timedelta(seconds=61)
    await push_bounded(world, again)
    link = await world.link()
    assert link is not None and link.failure_count == 2 and link.next_allowed_at is not None
    assert link.next_allowed_at - again > timedelta(seconds=100)


async def test_a_later_success_clears_the_error_and_the_back_off(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    reject(world)
    await push_bounded(world)
    world.providers.calendar = FakeCalendarProvider(world.cal.calendars, flavor=world.flavor)
    await push_bounded(world, world.now + timedelta(seconds=61))
    link = await world.link()
    assert link is not None
    assert (link.error_code, link.failure_count, link.next_allowed_at) == (None, None, None)
    assert link.last_pushed_at is not None
    assert len(world.cal.events(CAL)) == 3


async def test_one_event_the_provider_keeps_rejecting_does_not_stop_the_others(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    cal = reject(world, "stop:")
    await push_bounded(world)
    assert sorted(e.rumbo_id or "" for e in cal.events(CAL))[0].startswith("day:")
    assert len(cal.events(CAL)) == 2  # both days were created
    assert len(await world.rows()) == 2
    link = await world.link()
    assert link is not None and link.error_code == "provider_error" and link.last_pushed_at is None
    # Once it works again the rejected event is created and the error is gone.
    world.providers.calendar = FakeCalendarProvider(world.cal.calendars, flavor=world.flavor)
    await push_bounded(world, world.now + timedelta(seconds=61))
    link = await world.link()
    assert link is not None and link.error_code is None
    assert len(await world.rows()) == 3


class DeleteRejecting(FakeCalendarProvider):
    async def delete_event(self, *args: Any, **kwargs: Any) -> Any:
        raise CalendarError("refused")


async def test_a_removing_link_whose_deletes_keep_failing_is_dropped_after_a_day(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    await world.push()
    world.providers.calendar = DeleteRejecting(world.cal.calendars, flavor=world.flavor)
    async with world.maker() as s:
        await links.disable(s, world.trip_id, world.user_id)
    await push_bounded(world)
    link = await world.link()
    assert link is not None and link.status == "removing" and link.error_code == "provider_error"
    assert len(await world.rows()) == 3
    await world.edit(TripCalendarLink, world.link_id, updated_at=world.now - timedelta(hours=25))
    await push_bounded(world, world.now + timedelta(days=1))
    assert await world.link() is None and await world.rows() == []


async def test_confirming_the_same_calendar_again_lifts_the_back_off(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    reject(world)
    await push_bounded(world)
    async with world.maker() as s:
        link = await s.get(TripCalendarLink, world.link_id)
        assert link is not None
        chosen = type("C", (), {"id": link.calendar_id, "name": "Cal"})()
        links._confirm_existing(link, chosen)  # type: ignore[arg-type]
        await s.commit()
    link = await world.link()
    assert link is not None and link.next_allowed_at is None and link.error_code == "provider_error"


async def test_a_calendar_the_user_may_not_write_to_gets_the_read_only_error(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    world.providers.calendar = ReadOnly(world.cal.calendars, flavor=world.flavor)
    await push_bounded(world)
    link = await world.link()
    assert link is not None and link.error_code == "calendar_read_only"
    assert link.failure_count == 1 and link.next_allowed_at is not None


async def test_a_mix_of_forbidden_and_other_refusals_stays_a_provider_error(
    world: World, trip: tuple[Day, Day, Stop]
) -> None:
    world.providers.calendar = MixedRefusals(world.cal.calendars, flavor=world.flavor)
    await push_bounded(world)
    link = await world.link()
    assert link is not None and link.error_code == "provider_error"
