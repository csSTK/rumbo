"""The calendar pull job: stop time changes come back, everything else is reverted or queued."""

import asyncio
import logging
from collections.abc import AsyncIterator
from datetime import UTC, date, datetime, time, timedelta

import pytest
from sqlalchemy import delete, text

from rumbo.bookings.models import Booking
from rumbo.calendar_sync.models import CalendarEventMap, TripCalendarLink
from rumbo.calendar_sync.pull import pull_calendars
from rumbo.integrations.calendar.base import CalendarError, FullResyncRequired, RateLimited
from rumbo.trips.models import Day, Place, Stop, Trip, TripMember
from tests.calendar_sync.test_push import CAL, TITLE, Maker, World, watch

D1 = date(2026, 6, 10)


@pytest.fixture(autouse=True)
async def _cleanup(maker: Maker) -> AsyncIterator[None]:
    yield
    async with maker() as s:
        await s.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        await s.execute(delete(Trip).where(Trip.title == TITLE))
        await s.execute(delete(Place).where(Place.name.like("inb-calpush-%")))
        await s.commit()


@pytest.fixture(params=["google", "caldav"])
async def world(request: pytest.FixtureRequest, maker: Maker) -> World:
    w = World(maker, request.param)
    await w.setup()
    return w


def at(h: int, m: int = 0, day: date = D1) -> datetime:
    """A Lisbon (UTC+1 in June) wall time as an instant."""
    return datetime(day.year, day.month, day.day, h, m, tzinfo=UTC) - timedelta(hours=1)


async def pull(w: World, at_: datetime | None = None, *, limit: int = 30) -> int:
    return await pull_calendars(w.maker, at_ or w.now, w.providers, limit)  # type: ignore[arg-type]


async def row(w: World, subject_id) -> CalendarEventMap:  # type: ignore[no-untyped-def]
    return next(r for r in await w.rows() if r.subject_id == subject_id)


async def setup(w: World) -> tuple[Day, Stop, str]:
    d1 = await w.day(1)
    await w.day(2)
    stop = await w.stop(d1)
    await w.push()
    await pull(w)  # first listing: stores the token, nothing to apply
    return d1, stop, (await row(w, stop.id)).remote_id


async def stop_now(w: World, stop: Stop) -> Stop:
    async with w.maker() as s:
        return await s.get(Stop, stop.id)  # type: ignore[return-value]


async def test_a_moved_and_resized_stop_event_updates_the_stop_without_an_echo_push(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    world.cal.move_event(CAL, remote, at(10, 30), at(12, 0))
    assert await pull(world) == 1
    s = await stop_now(world, stop)
    assert s.planned_arrival == time(10, 30) and s.duration_minutes == 90
    assert s.version == 2
    r = await row(world, stop.id)
    assert r.pushed_version == 2 and r.state == "synced" and r.note_code is None
    before = len(world.cal.calls)
    assert await world.push() == 0
    assert [c for c in world.cal.calls[before:] if c[0] != "list_changes"] == []
    assert await pull(world) == 0  # the second listing carries no new change
    assert (await stop_now(world, stop)).version == 2


async def test_a_stop_edited_in_rumbo_after_the_push_wins_and_the_event_is_overwritten(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    await world.edit(Stop, stop.id, planned_arrival=time(9, 0))
    world.cal.move_event(CAL, remote, at(10, 30), at(11, 30))
    await pull(world)
    assert (await stop_now(world, stop)).planned_arrival == time(9, 0)
    assert (await row(world, stop.id)).note_code is None
    assert await world.push() == 1
    assert (await world.cal.get_event(CAL, remote)).start == at(9, 0)


async def _moved_after_unrelated_edit(world: World, **values: object) -> Stop:
    _, stop, remote = await setup(world)
    await world.edit(Stop, stop.id, **values)
    assert await asyncio.wait_for(world.push(), 30) == 0  # nothing the event shows changed
    world.cal.move_event(CAL, remote, at(10, 30), at(12, 0))
    assert await asyncio.wait_for(pull(world), 30) == 1
    return stop


async def test_a_calendar_move_applies_after_a_notes_only_edit_in_rumbo(world: World) -> None:
    stop = await _moved_after_unrelated_edit(world, notes="bring cash")
    s = await stop_now(world, stop)
    assert s.planned_arrival == time(10, 30) and s.duration_minutes == 90
    r = await row(world, stop.id)
    assert r.pushed_version == s.version and r.note_code is None
    before = len(world.cal.calls)
    assert await asyncio.wait_for(world.push(), 30) == 0  # no revert is pushed
    assert [c for c in world.cal.calls[before:] if c[0] != "list_changes"] == []


async def test_a_calendar_move_applies_after_the_day_was_reordered(world: World) -> None:
    stop = await _moved_after_unrelated_edit(world, position=2)
    s = await stop_now(world, stop)
    assert s.planned_arrival == time(10, 30) and s.duration_minutes == 90
    assert (await row(world, stop.id)).note_code is None
    before = len(world.cal.calls)
    assert await asyncio.wait_for(world.push(), 30) == 0
    assert [c for c in world.cal.calls[before:] if c[0] != "list_changes"] == []


async def test_a_calendar_move_applies_after_a_notes_edit_with_no_push_in_between(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    await world.edit(Stop, stop.id, notes="bring cash")
    world.cal.move_event(CAL, remote, at(10, 30), at(12, 0))
    assert await asyncio.wait_for(pull(world), 30) == 1
    s = await stop_now(world, stop)
    assert s.planned_arrival == time(10, 30) and s.duration_minutes == 90
    assert (await row(world, stop.id)).note_code is None
    before = len(world.cal.calls)
    assert await asyncio.wait_for(world.push(), 30) == 0  # no revert is pushed
    assert [c for c in world.cal.calls[before:] if c[0] != "list_changes"] == []
    assert (await world.cal.get_event(CAL, remote)).start == at(10, 30)


async def test_a_time_edited_in_rumbo_after_a_notes_edit_still_wins_over_the_calendar_move(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    await world.edit(Stop, stop.id, notes="bring cash")
    await asyncio.wait_for(world.push(), 30)
    await world.edit(Stop, stop.id, planned_arrival=time(9, 0))
    world.cal.move_event(CAL, remote, at(10, 30), at(11, 30))
    await asyncio.wait_for(pull(world), 30)
    assert (await stop_now(world, stop)).planned_arrival == time(9, 0)
    assert await asyncio.wait_for(world.push(), 30) == 1
    assert (await world.cal.get_event(CAL, remote)).start == at(9, 0)


async def test_a_move_to_another_date_is_reverted_with_a_note_stored_once(world: World) -> None:
    _, stop, remote = await setup(world)
    world.cal.move_event(
        CAL, remote, at(10, 0, D1 + timedelta(days=1)), at(11, 0, D1 + timedelta(days=1))
    )
    await pull(world)
    assert (await stop_now(world, stop)).planned_arrival == time(10, 0)
    assert (await stop_now(world, stop)).version == 1
    r = await row(world, stop.id)
    assert r.note_code == "other_date_reverted" and r.note_at is not None
    first_note_at = r.note_at
    assert await pull(world) == 0
    assert (await row(world, stop.id)).note_at == first_note_at
    assert await world.push() == 1
    assert (await world.cal.get_event(CAL, remote)).start == at(10, 0)
    assert (await row(world, stop.id)).note_code == "other_date_reverted"
    assert await world.push() == 0


async def test_any_move_by_a_viewer_is_reverted(world: World) -> None:
    _, stop, remote = await setup(world)
    await world.edit(TripMember, (world.trip_id, world.user_id), role="viewer")
    world.cal.move_event(CAL, remote, at(10, 30), at(11, 30))
    await pull(world)
    assert (await stop_now(world, stop)).planned_arrival == time(10, 0)
    assert (await row(world, stop.id)).note_code == "viewer_reverted"
    await world.push()
    assert (await world.cal.get_event(CAL, remote)).start == at(10, 0)


async def test_a_moved_day_event_is_reverted_as_read_only(world: World) -> None:
    d1, _, _ = await setup(world)
    remote = (await row(world, d1.id)).remote_id
    world.cal.move_event(CAL, remote, D1 + timedelta(days=3), D1 + timedelta(days=4))
    await pull(world)
    assert (await row(world, d1.id)).note_code == "readonly_reverted"
    await world.push()
    assert (await world.cal.get_event(CAL, remote)).start == D1
    assert (await row(world, d1.id)).note_code == "readonly_reverted"


async def test_a_moved_booking_event_leaves_the_booking_and_is_restored(world: World) -> None:
    await setup(world)
    b = Booking(
        trip_id=world.trip_id,
        type="train",
        provider="CP",
        starts_at=datetime(2026, 6, 10, 8, 0, tzinfo=UTC),
        ends_at=datetime(2026, 6, 10, 10, 0, tzinfo=UTC),
    )
    await world.add(b)
    await world.push()
    r = await row(world, b.id)
    world.cal.move_event(
        CAL,
        r.remote_id,
        datetime(2026, 6, 10, 9, tzinfo=UTC),
        datetime(2026, 6, 10, 11, tzinfo=UTC),
    )
    await pull(world)
    async with world.maker() as s:
        saved = await s.get(Booking, b.id)
        assert saved is not None and saved.starts_at == datetime(2026, 6, 10, 8, 0, tzinfo=UTC)
        assert saved.version == 1
    assert (await row(world, b.id)).note_code == "readonly_reverted"
    await world.push()
    assert (await world.cal.get_event(CAL, r.remote_id)).start == datetime(
        2026, 6, 10, 8, tzinfo=UTC
    )


async def test_a_deleted_stop_event_creates_one_pending_removal_and_keeps_the_stop(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    world.cal.remote_delete(CAL, remote)
    await pull(world)
    await pull(world)
    r = await row(world, stop.id)
    assert r.state == "pending_removal"
    assert (await stop_now(world, stop)).deleted_at is None
    before = world.cal.call_count("create_event")
    await world.push()
    assert world.cal.call_count("create_event") == before  # waits for the decision
    assert len([x for x in await world.rows() if x.state == "pending_removal"]) == 1


async def test_a_viewers_deleted_stop_event_is_recreated_without_a_pending_item(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    await world.edit(TripMember, (world.trip_id, world.user_id), role="viewer")
    world.cal.remote_delete(CAL, remote)
    await pull(world)
    r = await row(world, stop.id)
    assert r.state == "synced" and r.note_code == "viewer_reverted"
    await world.push()
    again = await row(world, stop.id)
    assert again.remote_id and again.state == "synced"
    assert await world.cal.get_event(CAL, again.remote_id)
    assert len(await world.rows()) == 3


async def test_a_deleted_day_event_is_recreated_on_the_next_push(world: World) -> None:
    d1, _, _ = await setup(world)
    remote = (await row(world, d1.id)).remote_id
    world.cal.remote_delete(CAL, remote)
    await pull(world)
    assert (await row(world, d1.id)).note_code == "readonly_reverted"
    await world.push()
    assert len(world.cal.events(CAL)) == 3
    assert len(await world.rows()) == 3


async def test_a_stop_deleted_in_rumbo_and_in_the_calendar_leaves_no_pending_item(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    await world.edit(Stop, stop.id, deleted_at=datetime.now(UTC))
    world.cal.remote_delete(CAL, remote)
    await pull(world)
    await world.push()
    assert len(await world.rows()) == 2


async def test_an_expired_sync_token_triggers_a_full_resync(world: World) -> None:
    _, stop, remote = await setup(world)
    link = await world.link()
    assert link is not None and link.sync_token is not None
    world.cal.expire_sync_tokens()
    world.cal.move_event(CAL, remote, at(10, 30), at(11, 30))
    await pull(world)
    assert (await stop_now(world, stop)).planned_arrival == time(10, 30)
    assert [c[2] for c in world.cal.calls if c[0] == "list_changes"][-1] == ""
    assert (await world.link()).sync_token != link.sync_token  # type: ignore[union-attr]


async def test_a_full_listing_notices_events_deleted_while_the_token_was_lost(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    async with world.maker() as s:
        link = await s.get(TripCalendarLink, world.link_id)
        assert link is not None
        link.sync_token = None
        await s.commit()
    world.cal.remote_delete(CAL, remote)
    await pull(world)
    assert (await row(world, stop.id)).state == "pending_removal"


async def test_a_quiet_run_makes_one_listing_call_and_no_changes(world: World) -> None:
    await setup(world)
    before = len(world.cal.calls)
    assert await pull(world) == 0
    assert [c[0] for c in world.cal.calls[before:]] == ["list_changes"]
    link = await world.link()
    assert link is not None and link.last_pulled_at is not None


async def test_a_rate_limit_backs_the_account_off_and_the_next_allowed_run_resumes(
    world: World,
) -> None:
    _, stop, remote = await setup(world)
    world.cal.move_event(CAL, remote, at(10, 30), at(11, 30))
    world.cal.fail_next(RateLimited(120), method="list_changes")
    await pull(world)
    acc = await world.account()
    assert acc is not None and acc.next_allowed_at == world.now + timedelta(seconds=120)
    assert await pull(world) == 0  # still backing off: no call
    later = world.now + timedelta(seconds=121)
    assert await pull(world, later) == 1
    assert (await stop_now(world, stop)).planned_arrival == time(10, 30)


async def test_the_call_budget_limits_listings_per_run(world: World) -> None:
    await setup(world)
    before = len(world.cal.calls)
    await pull(world, limit=0)
    assert world.cal.calls[before:] == []


async def test_links_in_removing_and_accounts_needing_reconnect_are_not_pulled(
    world: World,
) -> None:
    await setup(world)
    before = len(world.cal.calls)
    async with world.maker() as s:
        link = await s.get(TripCalendarLink, world.link_id)
        assert link is not None
        link.status = "removing"
        await s.commit()
    await pull(world)
    assert world.cal.calls[before:] == []


async def test_logs_carry_no_secrets_or_event_content(
    world: World, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    _, _, remote = await setup(world)
    world.cal.move_event(CAL, remote, at(10, 30), at(11, 30))
    world.cal.fail_next(FullResyncRequired(), method="list_changes")
    await pull(world)
    text = caplog.text
    for secret in ("access-secret", "refresh-secret", "pw-secret", "inb-calpush-Secret"):
        assert secret not in text


async def test_the_listing_and_the_apply_run_with_no_open_transaction_or_link_lock(
    world: World,
) -> None:
    watched = watch(world)
    _, stop, remote = await asyncio.wait_for(setup(world), 60)
    watched.move_event(CAL, remote, at(10, 30), at(12, 0))
    assert await asyncio.wait_for(pull(world), 30) == 1
    assert watched.violations == []
    assert watched.checks >= 3
    assert (await stop_now(world, stop)).planned_arrival == time(10, 30)


async def test_a_pull_whose_link_is_disabled_meanwhile_stores_nothing(world: World) -> None:
    _, stop, remote = await setup(world)
    world.cal.move_event(CAL, remote, at(10, 30), at(12, 0))
    inner = world.cal
    original = inner.list_changes

    async def disabling(calendar_id: str, token: str | None):  # type: ignore[no-untyped-def]
        changes = await original(calendar_id, token)
        # Bounded: on code that holds the link row lock this would wait forever.
        await asyncio.wait_for(world.edit(TripCalendarLink, world.link_id, status="removing"), 5)
        return changes

    inner.list_changes = disabling  # type: ignore[method-assign]
    assert await asyncio.wait_for(pull(world), 30) == 0
    assert (await stop_now(world, stop)).planned_arrival == time(10, 0)


async def test_a_gone_calendar_stores_an_error_and_is_not_listed_before_the_back_off(
    world: World,
) -> None:
    await setup(world)
    await world.edit(TripCalendarLink, world.link_id, calendar_id="deleted@example.com")
    await asyncio.wait_for(pull(world), 30)
    link = await world.link()
    assert link is not None and link.error_code == "calendar_gone" and link.failure_count == 1
    before = len(world.cal.calls)
    await asyncio.wait_for(pull(world, world.now + timedelta(seconds=10)), 30)
    assert len(world.cal.calls) == before
    await asyncio.wait_for(pull(world, world.now + timedelta(seconds=61)), 30)
    link = await world.link()
    assert len(world.cal.calls) > before
    assert link is not None and link.failure_count == 2


async def test_a_provider_error_while_listing_stores_an_error(world: World) -> None:
    await setup(world)
    world.cal.fail_next(CalendarError("boom"), method="list_changes")
    await asyncio.wait_for(pull(world), 30)
    link = await world.link()
    assert link is not None and link.error_code == "provider_error"
    assert link.next_allowed_at is not None and link.next_allowed_at > world.now


async def _timed_setup(w: World) -> tuple[Stop, str]:
    d1 = await w.day(1)
    await w.day(2)
    stop = await w.stop(d1, time(20, 0))
    await w.edit(Stop, stop.id, planned_departure=time(21, 0))
    await w.push()
    await pull(w)
    return stop, (await row(w, stop.id)).remote_id


async def test_an_event_moved_past_midnight_keeps_both_times_and_the_next_day_departure(
    world: World,
) -> None:
    stop, remote = await _timed_setup(world)
    world.cal.move_event(CAL, remote, at(22, 0), at(1, 0, D1 + timedelta(days=1)))
    assert await pull(world) == 1
    s = await stop_now(world, stop)
    assert s.planned_arrival == time(22, 0) and s.planned_departure == time(1, 0)
    assert s.duration_minutes == 180


async def test_an_event_of_a_day_or_longer_clears_the_departure(world: World) -> None:
    stop, remote = await _timed_setup(world)
    world.cal.move_event(CAL, remote, at(10, 0), at(10, 0, D1 + timedelta(days=1)))
    assert await pull(world) == 1
    s = await stop_now(world, stop)
    assert s.planned_arrival == time(10, 0) and s.planned_departure is None
    assert s.duration_minutes == 1440
