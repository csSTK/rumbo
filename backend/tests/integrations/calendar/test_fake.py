from datetime import UTC, date, datetime, timedelta

import pytest

from rumbo.integrations.calendar.base import (
    AuthRevoked,
    CalendarEvent,
    FullResyncRequired,
    NotFound,
    PreconditionFailed,
    RateLimited,
)
from rumbo.integrations.calendar.fake import FakeCalendarProvider


def day(rumbo_id: str = "day:1", title: str = "Day 1") -> CalendarEvent:
    return CalendarEvent(title, date(2026, 7, 2), date(2026, 7, 3), rumbo_id=rumbo_id)


def timed(rumbo_id: str = "stop:1") -> CalendarEvent:
    start = datetime(2026, 7, 2, 9, tzinfo=UTC)
    return CalendarEvent("Visit", start, start + timedelta(hours=1), rumbo_id=rumbo_id, tz="UTC")


async def test_create_returns_remote_id_and_etag_and_records_the_call() -> None:
    fake = FakeCalendarProvider()
    created = await fake.create_event("primary", day())
    assert created.remote_id and created.etag
    assert fake.calls == [("create_event", "primary", "day:1")]
    assert fake.events() == [created]


async def test_unknown_calendar_raises_not_found() -> None:
    with pytest.raises(NotFound):
        await FakeCalendarProvider().create_event("nope", day())


async def test_update_with_matching_etag_changes_the_etag() -> None:
    fake = FakeCalendarProvider()
    created = await fake.create_event("primary", day())
    updated = await fake.update_event(
        "primary",
        created.remote_id,
        day(title="Renamed"),
        created.etag,  # type: ignore[arg-type]
    )
    assert updated.title == "Renamed" and updated.etag != created.etag
    assert updated.remote_id == created.remote_id


async def test_update_with_stale_etag_raises_precondition_failed() -> None:
    fake = FakeCalendarProvider()
    created = await fake.create_event("primary", day())
    fake.move_event("primary", created.remote_id, date(2026, 7, 5), date(2026, 7, 6))  # type: ignore[arg-type]
    with pytest.raises(PreconditionFailed):
        await fake.update_event("primary", created.remote_id, day(), created.etag)  # type: ignore[arg-type]
    # unconditional overwrite works
    await fake.update_event("primary", created.remote_id, day(), None)  # type: ignore[arg-type]


async def test_update_of_missing_event_raises_not_found() -> None:
    with pytest.raises(NotFound):
        await FakeCalendarProvider().update_event("primary", "x", day(), None)


async def test_delete_is_idempotent_and_checks_etag() -> None:
    fake = FakeCalendarProvider()
    created = await fake.create_event("primary", day())
    with pytest.raises(PreconditionFailed):
        await fake.delete_event("primary", created.remote_id, "wrong")  # type: ignore[arg-type]
    await fake.delete_event("primary", created.remote_id, created.etag)  # type: ignore[arg-type]
    await fake.delete_event("primary", created.remote_id)  # type: ignore[arg-type]
    assert fake.events() == []


async def test_get_and_find_by_rumbo_id() -> None:
    fake = FakeCalendarProvider()
    created = await fake.create_event("primary", day())
    assert await fake.get_event("primary", created.remote_id) == created  # type: ignore[arg-type]
    assert await fake.find_by_rumbo_id("primary", "day:1") == created
    assert await fake.find_by_rumbo_id("primary", "day:2") is None
    with pytest.raises(NotFound):
        await fake.get_event("primary", "missing")


async def test_full_listing_reports_only_rumbo_events() -> None:
    fake = FakeCalendarProvider()
    await fake.create_event("primary", day())
    fake.add_foreign_event("primary", day("ignored", "Dentist"))
    changes = await fake.list_changes("primary", None)
    assert [e.rumbo_id for e in changes.changed] == ["day:1"]
    assert changes.full and changes.deleted == []
    assert changes.next_token is not None


async def test_incremental_listing_reports_moves_and_deletions_once() -> None:
    fake = FakeCalendarProvider()
    a = await fake.create_event("primary", timed("stop:1"))
    b = await fake.create_event("primary", timed("stop:2"))
    token = (await fake.list_changes("primary", None)).next_token
    assert (await fake.list_changes("primary", token)).changed == []

    new_start = datetime(2026, 7, 2, 10, 30, tzinfo=UTC)
    fake.move_event("primary", a.remote_id, new_start, new_start + timedelta(hours=2))  # type: ignore[arg-type]
    fake.remote_delete("primary", b.remote_id)  # type: ignore[arg-type]
    changes = await fake.list_changes("primary", token)
    assert [(e.rumbo_id, e.start) for e in changes.changed] == [("stop:1", new_start)]
    assert changes.deleted == [b.remote_id]
    assert not changes.full

    again = await fake.list_changes("primary", changes.next_token)
    assert again.changed == [] and again.deleted == []


async def test_own_writes_show_up_as_changes_with_the_new_etag() -> None:
    fake = FakeCalendarProvider()
    token = (await fake.list_changes("primary", None)).next_token
    created = await fake.create_event("primary", day())
    (change,) = (await fake.list_changes("primary", token)).changed
    assert change.etag == created.etag


async def test_expired_token_raises_full_resync_required() -> None:
    fake = FakeCalendarProvider()
    token = (await fake.list_changes("primary", None)).next_token
    fake.expire_sync_tokens()
    with pytest.raises(FullResyncRequired):
        await fake.list_changes("primary", token)
    fresh = (await fake.list_changes("primary", None)).next_token
    assert (await fake.list_changes("primary", fresh)).changed == []


async def test_simulated_failures_fire_once_for_the_named_method() -> None:
    fake = FakeCalendarProvider()
    fake.fail_next(RateLimited(30), method="create_event")
    fake.fail_next(AuthRevoked())
    with pytest.raises(RateLimited) as err:
        await fake.create_event("primary", day())
    assert err.value.retry_after == 30
    with pytest.raises(AuthRevoked):
        await fake.list_calendars()
    assert len(await fake.list_calendars()) == 1


async def test_caldav_flavor_uses_a_deterministic_uid_and_rejects_duplicates() -> None:
    fake = FakeCalendarProvider(flavor="caldav")
    created = await fake.create_event("primary", day())
    assert created.remote_id == "day:1@rumbo.invalid.ics"
    with pytest.raises(PreconditionFailed):
        await fake.create_event("primary", day())


async def test_google_flavor_generates_distinct_ids_and_aclose_is_recorded() -> None:
    fake = FakeCalendarProvider()
    a = await fake.create_event("primary", day("day:1"))
    b = await fake.create_event("primary", day("day:1"))
    assert a.remote_id != b.remote_id
    await fake.aclose()
    assert fake.closed
