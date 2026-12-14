import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.calendar_sync.models import (
    CalendarAccount,
    CalendarEventMap,
    CalendarOAuthState,
    TripCalendarLink,
)
from rumbo.common.crypto import SecretCipher
from rumbo.trips.models import Trip


async def _user(db: AsyncSession) -> User:
    user = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
    db.add(user)
    await db.flush()
    return user


def _account(user: User, **overrides: object) -> CalendarAccount:
    values: dict[str, object] = {
        "user_id": user.id,
        "provider": "google",
        "credentials_encrypted": SecretCipher("k" * 32).encrypt("refresh-token"),
        "hint": "me@example.com",
    }
    values.update(overrides)
    return CalendarAccount(**values)


def _state(user: User, **overrides: object) -> CalendarOAuthState:
    now = datetime.now(UTC)
    values: dict[str, object] = {
        "state_hash": uuid.uuid4().hex + uuid.uuid4().hex,
        "user_id": user.id,
        "session_hash": uuid.uuid4().hex + uuid.uuid4().hex,
        "code_verifier_encrypted": SecretCipher("k" * 32).encrypt("verifier"),
        "expires_at": now + timedelta(minutes=10),
    }
    values.update(overrides)
    return CalendarOAuthState(**values)


async def test_account_defaults(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    await db_session.flush()
    await db_session.refresh(account)
    assert account.id is not None
    assert account.status == "active"
    assert account.failure_count == 0
    assert account.next_allowed_at is None
    assert account.caldav_url is None
    assert account.caldav_username is None
    assert account.created_at is not None
    assert account.updated_at is not None


async def test_rejects_second_account_for_same_user(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user))
    await db_session.flush()
    db_session.add(_account(user, provider="caldav"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_rejects_unknown_provider(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user, provider="outlook"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_rejects_unknown_status(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user, status="paused"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize("status", ["active", "reconnect_needed", "disconnecting"])
async def test_accepts_known_statuses(db_session: AsyncSession, status: str) -> None:
    user = await _user(db_session)
    db_session.add(_account(user, status=status))
    await db_session.flush()


async def test_credentials_are_stored_as_cipher_tokens(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user))
    db_session.add(_state(await _user(db_session)))
    await db_session.flush()
    creds = (
        await db_session.execute(text("SELECT credentials_encrypted FROM calendar_accounts"))
    ).scalar_one()
    verifier = (
        await db_session.execute(text("SELECT code_verifier_encrypted FROM calendar_oauth_states"))
    ).scalar_one()
    assert creds.startswith("v1:") and creds != "refresh-token"
    assert verifier.startswith("v1:") and verifier != "verifier"


async def test_state_defaults(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    state = _state(user)
    db_session.add(state)
    await db_session.flush()
    await db_session.refresh(state)
    assert state.used_at is None
    assert state.created_at is not None


async def test_deleting_user_cascades_accounts_and_states(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user))
    db_session.add(_state(user))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    db_session.expire_all()
    assert (await db_session.execute(select(CalendarAccount))).first() is None
    assert (await db_session.execute(select(CalendarOAuthState))).first() is None


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Iceland", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    return trip


def _link(
    trip: Trip, user: User, account: CalendarAccount, **overrides: object
) -> TripCalendarLink:
    values: dict[str, object] = {
        "trip_id": trip.id,
        "user_id": user.id,
        "account_id": account.id,
        "calendar_id": f"cal-{uuid.uuid4().hex}@group.calendar.google.com",
    }
    values.update(overrides)
    return TripCalendarLink(**values)


async def test_link_defaults(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    trip = await _trip(db_session)
    link = _link(trip, user, account)
    db_session.add(link)
    await db_session.flush()
    await db_session.refresh(link)
    assert link.id is not None
    assert link.status == "active"
    assert link.calendar_name is None
    assert link.sync_token is None
    assert link.last_pushed_at is None
    assert link.last_pulled_at is None
    assert link.created_at is not None
    assert link.updated_at is not None


async def test_rejects_second_link_for_same_trip_and_user(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    trip = await _trip(db_session)
    db_session.add(_link(trip, user, account))
    await db_session.flush()
    db_session.add(_link(trip, user, account, calendar_id="other-calendar"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_allows_links_for_different_trips_and_users(db_session: AsyncSession) -> None:
    first_user, second_user = await _user(db_session), await _user(db_session)
    first_account, second_account = _account(first_user), _account(second_user)
    db_session.add_all([first_account, second_account])
    first_trip, second_trip = await _trip(db_session), await _trip(db_session)
    db_session.add_all(
        [
            _link(first_trip, first_user, first_account),
            _link(second_trip, first_user, first_account),
            _link(first_trip, second_user, second_account),
        ]
    )
    await db_session.flush()


async def test_rejects_unknown_link_status(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    trip = await _trip(db_session)
    db_session.add(_link(trip, user, account, status="paused"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize("status", ["active", "removing"])
async def test_accepts_known_link_statuses(db_session: AsyncSession, status: str) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    trip = await _trip(db_session)
    db_session.add(_link(trip, user, account, status=status))
    await db_session.flush()


async def test_deleting_trip_cascades_links(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    trip = await _trip(db_session)
    db_session.add(_link(trip, user, account))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM trips WHERE id = :id"), {"id": trip.id})
    db_session.expire_all()
    assert (await db_session.execute(select(TripCalendarLink))).first() is None


async def test_deleting_user_cascades_links(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    trip = await _trip(db_session)
    db_session.add(_link(trip, user, account))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    db_session.expire_all()
    assert (await db_session.execute(select(TripCalendarLink))).first() is None


async def test_deleting_account_cascades_links(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    trip = await _trip(db_session)
    db_session.add(_link(trip, user, account))
    user_id = user.id
    await db_session.flush()
    await db_session.execute(
        text("DELETE FROM calendar_accounts WHERE id = :id"), {"id": account.id}
    )
    db_session.expire_all()
    assert (await db_session.execute(select(TripCalendarLink))).first() is None
    assert (await db_session.execute(select(User).where(User.id == user_id))).first() is not None


async def _linked(db: AsyncSession, trip: Trip | None = None) -> TripCalendarLink:
    user = await _user(db)
    account = _account(user)
    db.add(account)
    await db.flush()
    trip = trip or await _trip(db)
    link = _link(trip, user, account)
    db.add(link)
    await db.flush()
    return link


def _event(link: TripCalendarLink, **overrides: object) -> CalendarEventMap:
    subject_id = uuid.uuid4()
    values: dict[str, object] = {
        "link_id": link.id,
        "subject_kind": "stop",
        "subject_id": subject_id,
        "rumbo_id": f"stop:{subject_id}",
        "remote_id": uuid.uuid4().hex,
        "content_hash": "a" * 64,
    }
    values.update(overrides)
    return CalendarEventMap(**values)


async def test_event_map_defaults(db_session: AsyncSession) -> None:
    link = await _linked(db_session)
    row = _event(link)
    db_session.add(row)
    await db_session.flush()
    await db_session.refresh(row)
    assert row.state == "synced"
    assert row.remote_etag is None
    assert row.pushed_version is None
    assert row.pushed_start is None
    assert row.pushed_end is None
    assert row.pushed_tz is None
    assert row.note_code is None
    assert row.note_at is None
    assert row.created_at is not None
    assert row.updated_at is not None


async def test_rejects_duplicate_rumbo_id_in_one_link(db_session: AsyncSession) -> None:
    link = await _linked(db_session)
    first = _event(link)
    db_session.add(first)
    await db_session.flush()
    db_session.add(_event(link, subject_id=first.subject_id, rumbo_id=first.rumbo_id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_allows_same_rumbo_id_in_two_links_of_one_trip(db_session: AsyncSession) -> None:
    first = await _linked(db_session)
    trip = await db_session.get(Trip, first.trip_id)
    assert trip is not None
    second = await _linked(db_session, trip)
    row = _event(first)
    db_session.add(row)
    db_session.add(_event(second, subject_id=row.subject_id, rumbo_id=row.rumbo_id))
    await db_session.flush()


async def test_deleting_link_removes_its_event_rows(db_session: AsyncSession) -> None:
    link = await _linked(db_session)
    db_session.add_all([_event(link), _event(link, subject_kind="day", state="pending_removal")])
    await db_session.flush()
    await db_session.execute(
        text("DELETE FROM trip_calendar_links WHERE id = :id"), {"id": link.id}
    )
    db_session.expire_all()
    assert (await db_session.execute(select(CalendarEventMap))).first() is None


@pytest.mark.parametrize("kind", ["day", "stop", "booking", "lodging_in", "lodging_out"])
async def test_accepts_known_subject_kinds(db_session: AsyncSession, kind: str) -> None:
    link = await _linked(db_session)
    db_session.add(_event(link, subject_kind=kind))
    await db_session.flush()


async def test_rejects_unknown_subject_kind(db_session: AsyncSession) -> None:
    link = await _linked(db_session)
    db_session.add(_event(link, subject_kind="poll"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize("state", ["synced", "pending_removal", "delete_remote"])
async def test_accepts_known_event_states(db_session: AsyncSession, state: str) -> None:
    link = await _linked(db_session)
    db_session.add(_event(link, state=state))
    await db_session.flush()


async def test_rejects_unknown_event_state(db_session: AsyncSession) -> None:
    link = await _linked(db_session)
    db_session.add(_event(link, state="deleted"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize(
    "code", [None, "readonly_reverted", "other_date_reverted", "viewer_reverted"]
)
async def test_accepts_known_note_codes(db_session: AsyncSession, code: str | None) -> None:
    link = await _linked(db_session)
    db_session.add(_event(link, note_code=code, note_at=datetime.now(UTC) if code else None))
    await db_session.flush()


async def test_rejects_unknown_note_code(db_session: AsyncSession) -> None:
    link = await _linked(db_session)
    db_session.add(_event(link, note_code="whatever"))
    with pytest.raises(IntegrityError):
        await db_session.flush()
