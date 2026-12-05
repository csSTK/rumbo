import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.notifications.models import NOTIFICATION_KINDS, Notification, PushSubscription
from rumbo.trips.models import Trip

ENDPOINT = "https://push.example.com/send/abc"


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Portugal", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    return trip


async def _notification(db: AsyncSession, user: User, **kwargs: object) -> Notification:
    values: dict[str, object] = {"user_id": user.id, "kind": "transport_delay"}
    values.update(kwargs)
    notification = Notification(**values)
    db.add(notification)
    await db.flush()
    return notification


async def _subscription(db: AsyncSession, user: User, **kwargs: object) -> PushSubscription:
    values: dict[str, object] = {
        "user_id": user.id,
        "endpoint": ENDPOINT,
        "p256dh": "p256dh-key",
        "auth": "auth-secret",
    }
    values.update(kwargs)
    subscription = PushSubscription(**values)
    db.add(subscription)
    await db.flush()
    return subscription


def test_notification_kinds_are_the_documented_kinds() -> None:
    assert NOTIFICATION_KINDS == (
        "transport_delay",
        "transport_cancelled",
        "platform_change",
        "connection_at_risk",
        "booking_imported",
        "settle_up",
        "document_expiring",
        "poll_closed",
        "trip_invite",
        "poll_started",
    )


async def test_notification_defaults_to_unread_and_unpushed(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    notification = await _notification(db_session, user)
    assert notification.id is not None
    assert notification.trip_id is None
    assert notification.payload == {}
    assert notification.read_at is None
    assert notification.pushed_at is None
    assert notification.push_attempts == 0
    assert notification.next_push_at is None
    assert notification.created_at is not None


async def test_kind_accepts_every_listed_kind(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    for kind in NOTIFICATION_KINDS:
        await _notification(db_session, user, kind=kind)


async def test_kind_rejects_unknown_kind(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    with pytest.raises(IntegrityError):
        await _notification(db_session, user, kind="weather_alert")


async def test_push_attempts_cannot_be_negative(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    with pytest.raises(IntegrityError):
        await _notification(db_session, user, push_attempts=-1)


async def test_notification_may_belong_to_no_trip(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    await _notification(db_session, user, trip_id=trip.id)
    await _notification(db_session, user)


async def test_deleting_trip_removes_its_notifications(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    await _notification(db_session, user, trip_id=trip.id)
    await db_session.execute(text("DELETE FROM trips WHERE id = :id"), {"id": trip.id})
    assert (await db_session.execute(select(Notification))).first() is None


async def test_deleting_user_removes_notifications_and_subscriptions(
    db_session: AsyncSession,
) -> None:
    user = await _user(db_session)
    await _notification(db_session, user)
    await _subscription(db_session, user)
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    assert (await db_session.execute(select(Notification))).first() is None
    assert (await db_session.execute(select(PushSubscription))).first() is None


async def test_subscription_defaults_have_no_success_yet(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    subscription = await _subscription(db_session, user)
    assert subscription.id is not None
    assert subscription.user_agent is None
    assert subscription.last_success_at is None
    assert subscription.created_at is not None


async def test_endpoint_is_unique(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    await _subscription(db_session, user)
    with pytest.raises(IntegrityError):
        await _subscription(db_session, user)


async def test_user_can_have_one_subscription_per_device(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    await _subscription(db_session, user, endpoint=ENDPOINT)
    await _subscription(db_session, user, endpoint=ENDPOINT + "/phone")


async def test_subscription_keys_are_required(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    with pytest.raises(IntegrityError):
        await _subscription(db_session, user, auth=None)
