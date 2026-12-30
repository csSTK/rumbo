import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.integrations.push.base import PushResult
from rumbo.integrations.push.base import PushSubscription as SenderSub
from rumbo.jobs import push_delivery
from rumbo.jobs.push_delivery import BACKOFF, MAX_ATTEMPTS, deliver_pushes
from rumbo.jobs.registry import JOBS
from rumbo.notifications.models import Notification, PushMute, PushSubscription
from tests.helpers.push import FakePushSender, login_session_id

Maker = async_sessionmaker[AsyncSession]
# Committed data (the delivery job uses its own sessions); the `maker` fixture deletes users
# with an `inb-` email at the end, their notifications and subscriptions go by cascade.
NOW = datetime(2026, 11, 13, 12, tzinfo=UTC)
EP = "https://fcm.googleapis.com/fcm/send/"


class Crash(BaseException):
    """Simulates the worker dying (not an Exception, like CancelledError)."""


async def _user(maker: Maker, locale: str = "en") -> User:
    async with maker() as s:
        user = User(email=f"inb-push-{uuid.uuid4().hex[:10]}@example.com", locale=locale)
        s.add(user)
        await s.commit()
        return user


async def _sub(maker: Maker, user: User, name: str) -> PushSubscription:
    async with maker() as s:
        sub = PushSubscription(
            user_id=user.id,
            session_id=await login_session_id(s, user.id),
            endpoint=f"{EP}{uuid.uuid4().hex[:6]}{name}",
            p256dh="p",
            auth="a",
        )
        s.add(sub)
        await s.commit()
        return sub


async def _note(
    maker: Maker,
    user: User,
    age: timedelta = timedelta(0),
    notif_kind: str = "document_expiring",
    **payload: object,
) -> uuid.UUID:
    async with maker() as s:
        n = Notification(
            user_id=user.id,
            kind=notif_kind,
            payload={"url": "/documents", **payload},
            created_at=NOW - age,
        )
        s.add(n)
        await s.commit()
        return n.id


async def _get(maker: Maker, nid: uuid.UUID) -> Notification:
    async with maker() as s:
        return await s.get_one(Notification, nid)


async def _endpoints(maker: Maker, user: User) -> list[str]:
    async with maker() as s:
        return list(
            (
                await s.scalars(
                    select(PushSubscription.endpoint).where(PushSubscription.user_id == user.id)
                )
            ).all()
        )


def test_registered() -> None:
    assert push_delivery.JOB in JOBS
    assert push_delivery.JOB.interval_seconds == 30


async def test_not_configured_is_a_noop(maker: Maker, monkeypatch: pytest.MonkeyPatch) -> None:
    user = await _user(maker)
    await _sub(maker, user, "1")
    nid = await _note(maker, user)
    assert await deliver_pushes(maker, NOW, None) == 0
    monkeypatch.setattr(push_delivery, "get_push_sender", lambda _s: None)
    async with maker() as s:
        assert await push_delivery.run_push_delivery(s, NOW) == 0
    n = await _get(maker, nid)
    assert n.pushed_at is None and n.push_attempts == 0


async def test_delivers_to_all_devices_in_the_users_language(maker: Maker) -> None:
    user = await _user(maker, "de")
    a, b = await _sub(maker, user, "a"), await _sub(maker, user, "b")
    nid = await _note(maker, user, kind="passport", date="2027-01-01")
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 1
    assert {s.endpoint for s, _ in sender.sent} == {a.endpoint, b.endpoint}
    payload = sender.sent[0][1]
    assert payload["kind"] == "document_expiring"
    assert payload["url"] == "/documents"
    assert payload["tag"]
    assert (
        "läuft" in payload["body"]
        and "Reisepass" in payload["body"]
        and "01.01.2027" in payload["body"]
    )
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0
    async with maker() as s:
        subs = (
            await s.scalars(select(PushSubscription).where(PushSubscription.user_id == user.id))
        ).all()
    assert [x.last_success_at for x in subs] == [NOW, NOW]


async def test_stored_endpoint_of_an_unknown_service_is_dropped_without_a_request(
    maker: Maker,
) -> None:
    user = await _user(maker)
    async with maker() as s:
        s.add(
            PushSubscription(
                user_id=user.id,
                session_id=await login_session_id(s, user.id),
                endpoint="https://attacker.example/collect",
                p256dh="p",
                auth="a",
            )
        )
        await s.commit()
    good = await _sub(maker, user, "g")
    nid = await _note(maker, user, kind="passport", date="2027-01-01")
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 1
    assert [s.endpoint for s, _ in sender.sent] == [good.endpoint]
    assert await _endpoints(maker, user) == [good.endpoint]
    assert (await _get(maker, nid)).pushed_at == NOW


async def test_no_double_send(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    await _note(maker, user)
    sender = FakePushSender()
    await deliver_pushes(maker, NOW, sender)
    await deliver_pushes(maker, NOW + timedelta(minutes=10), sender)
    assert len(sender.sent) == 1


async def test_gone_subscription_is_deleted(maker: Maker) -> None:
    user = await _user(maker)
    gone, live = await _sub(maker, user, "gone"), await _sub(maker, user, "live")
    nid = await _note(maker, user)
    await deliver_pushes(maker, NOW, FakePushSender({gone.endpoint: PushResult.GONE}))
    assert await _endpoints(maker, user) == [live.endpoint]
    assert (await _get(maker, nid)).pushed_at == NOW


async def test_all_gone_is_done_without_retry(maker: Maker) -> None:
    user = await _user(maker)
    s1, s2 = await _sub(maker, user, "g1"), await _sub(maker, user, "g2")
    nid = await _note(maker, user)
    sender = FakePushSender({s1.endpoint: PushResult.GONE, s2.endpoint: PushResult.GONE})
    await deliver_pushes(maker, NOW, sender)
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0 and n.next_push_at is None
    assert await _endpoints(maker, user) == []
    assert await deliver_pushes(maker, NOW + timedelta(hours=1), sender) == 0


async def test_failure_backs_off_then_gives_up(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    nid = await _note(maker, user)
    sender = FakePushSender()
    sender.default = PushResult.FAILED
    now = NOW
    for attempt in range(1, MAX_ATTEMPTS + 1):
        assert await deliver_pushes(maker, now, sender) == 1
        n = await _get(maker, nid)
        assert n.push_attempts == attempt
        assert n.pushed_at is None
        if attempt < MAX_ATTEMPTS:
            assert n.next_push_at == now + BACKOFF[attempt - 1]
            assert await deliver_pushes(maker, now + timedelta(seconds=30), sender) == 0
            now = n.next_push_at
    assert len(sender.sent) == MAX_ATTEMPTS
    assert await deliver_pushes(maker, now + timedelta(hours=2), sender) == 0
    assert len(sender.sent) == MAX_ATTEMPTS


async def test_retry_then_success_sets_pushed(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    nid = await _note(maker, user)
    sender = FakePushSender()
    sender.default = PushResult.FAILED
    await deliver_pushes(maker, NOW, sender)
    sender.default = PushResult.OK
    assert await deliver_pushes(maker, NOW + BACKOFF[0], sender) == 1
    assert (await _get(maker, nid)).pushed_at == NOW + BACKOFF[0]
    assert await deliver_pushes(maker, NOW + timedelta(hours=1), sender) == 0


async def test_older_than_24h_is_not_sent(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    nid = await _note(maker, user, age=timedelta(hours=24, minutes=1))
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 0
    assert sender.sent == [] and (await _get(maker, nid)).pushed_at is None


async def test_user_without_subscriptions_is_marked_done(maker: Maker) -> None:
    user = await _user(maker)
    nid = await _note(maker, user)
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 1
    assert sender.sent == []
    assert (await _get(maker, nid)).pushed_at == NOW


async def test_other_users_devices_are_not_used(maker: Maker) -> None:
    a, b = await _user(maker), await _user(maker)
    await _sub(maker, b, "b-device")
    await _note(maker, a)
    sender = FakePushSender()
    await deliver_pushes(maker, NOW, sender)
    assert sender.sent == []


@pytest.mark.parametrize("bad", ["//evil.example/x", "https://evil.example/x", "javascript:1"])
async def test_deep_link_must_be_a_same_origin_path(maker: Maker, bad: str) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    await _note(maker, user, url=bad)
    sender = FakePushSender()
    await deliver_pushes(maker, NOW, sender)
    assert sender.sent[0][1]["url"] == "/"


class CrashingSender(FakePushSender):
    async def send(
        self, subscription: SenderSub, payload: dict[str, Any], ttl: int | None = None
    ) -> PushResult:
        await super().send(subscription, payload, ttl)
        raise Crash


async def test_crash_after_send_never_resends(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    nid = await _note(maker, user)
    crashing = CrashingSender()
    with pytest.raises(Crash):
        await deliver_pushes(maker, NOW, crashing)
    assert len(crashing.sent) == 1
    healthy = FakePushSender()
    assert await deliver_pushes(maker, NOW + timedelta(hours=1), healthy) == 0
    assert healthy.sent == []
    assert (await _get(maker, nid)).pushed_at is not None


class BlockingSender(FakePushSender):
    def __init__(self) -> None:
        super().__init__()
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def send(
        self, subscription: SenderSub, payload: dict[str, Any], ttl: int | None = None
    ) -> PushResult:
        self.started.set()
        await self.release.wait()
        return await super().send(subscription, payload, ttl)


async def test_no_row_lock_is_held_while_sending(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    nid = await _note(maker, user)
    sender = BlockingSender()
    task = asyncio.create_task(deliver_pushes(maker, NOW, sender))
    try:
        await asyncio.wait_for(sender.started.wait(), 10)

        async def mark_read() -> None:
            async with maker() as s, s.begin():
                await s.execute(
                    update(Notification).where(Notification.id == nid).values(read_at=NOW)
                )

        await asyncio.wait_for(mark_read(), 5)
    finally:
        sender.release.set()
    assert await asyncio.wait_for(task, 10) == 1
    assert (await _get(maker, nid)).read_at == NOW


async def test_concurrent_runs_send_each_notification_once(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    for _ in range(6):
        await _note(maker, user)
    sender = FakePushSender()
    counts = await asyncio.gather(*(deliver_pushes(maker, NOW, sender) for _ in range(3)))
    assert sum(counts) == 6
    assert len(sender.sent) == 6
    assert len({p["tag"] for _, p in sender.sent}) == 6


async def _mute(maker: Maker, user: User, group: str) -> None:
    async with maker() as s:
        s.add(PushMute(user_id=user.id, kind_group=group))
        await s.commit()


async def test_muted_kind_sends_no_push_and_is_never_retried(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    await _mute(maker, user, "document_expiry")
    nid = await _note(maker, user)
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 1
    assert sender.sent == []
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0
    await deliver_pushes(maker, NOW + timedelta(hours=2), sender)
    assert sender.sent == []


async def test_mute_covers_every_kind_of_its_group(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    await _mute(maker, user, "train_status")
    for kind in ("transport_delay", "transport_cancelled", "platform_change", "connection_at_risk"):
        await _note(maker, user, notif_kind=kind)
    sender = FakePushSender()
    await deliver_pushes(maker, NOW, sender)
    assert sender.sent == []


async def test_mute_leaves_other_groups_and_other_users_alone(maker: Maker) -> None:
    muted, other = await _user(maker), await _user(maker)
    for u in (muted, other):
        await _sub(maker, u, "a")
    await _mute(maker, muted, "document_expiry")
    await _note(maker, muted, notif_kind="poll_closed")
    await _note(maker, other)
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 2
    assert len(sender.sent) == 2


async def test_polls_mute_covers_poll_started(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    await _mute(maker, user, "poll_closed")
    nid = await _note(maker, user, notif_kind="poll_started")
    sender = FakePushSender()
    await deliver_pushes(maker, NOW, sender)
    assert sender.sent == []
    n = await _get(maker, nid)
    assert n.kind == "poll_started" and n.read_at is None and n.pushed_at == NOW


async def test_muted_notification_row_stays_in_the_list(maker: Maker) -> None:
    user = await _user(maker)
    await _mute(maker, user, "document_expiry")
    nid = await _note(maker, user)
    await deliver_pushes(maker, NOW, FakePushSender())
    n = await _get(maker, nid)
    assert n.read_at is None and n.kind == "document_expiring"


async def test_expired_time_critical_push_is_not_sent_or_retried(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    past = (NOW - timedelta(minutes=1)).isoformat()
    nid = await _note(maker, user, notif_kind="time_to_leave", expires_at=past)
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 1
    assert sender.sent == []
    n = await _get(maker, nid)
    assert n.pushed_at is not None and n.push_attempts == 0
    assert await deliver_pushes(maker, NOW + timedelta(minutes=5), sender) == 0


async def test_push_before_its_expiry_carries_the_time_left_as_ttl(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    await _note(
        maker,
        user,
        notif_kind="time_to_leave",
        expires_at=(NOW + timedelta(minutes=45)).isoformat(),
    )
    await _note(
        maker,
        user,
        notif_kind="time_to_leave",
        expires_at=(NOW + timedelta(days=3)).isoformat(),
    )
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 2
    assert sorted(t for t in sender.ttls if t is not None) == [2700, 86400]


async def test_kinds_without_an_expiry_keep_the_default_lifetime(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    nid = await _note(maker, user, age=timedelta(hours=23))
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 1
    assert sender.ttls == [None]
    assert (await _get(maker, nid)).pushed_at is not None
    old = await _note(maker, user, age=timedelta(hours=25))
    assert await deliver_pushes(maker, NOW, sender) == 0
    assert (await _get(maker, old)).pushed_at is None


async def test_unreadable_expiry_is_ignored(maker: Maker) -> None:
    user = await _user(maker)
    await _sub(maker, user, "a")
    await _note(maker, user, expires_at="soon")
    sender = FakePushSender()
    assert await deliver_pushes(maker, NOW, sender) == 1
    assert sender.ttls == [None]


async def test_failed_endpoint_is_not_tried_again_in_the_same_run(maker: Maker) -> None:
    hanging = await _user(maker)
    sub = await _sub(maker, hanging, "hang")
    notes = [await _note(maker, hanging, age=timedelta(minutes=30 - i)) for i in range(20)]
    other = await _user(maker)
    other_sub = await _sub(maker, other, "ok")
    other_note = await _note(maker, other)
    sender = FakePushSender({sub.endpoint: PushResult.FAILED})
    assert await deliver_pushes(maker, NOW, sender) == 21
    hang_sends = [s for s, _ in sender.sent if s.endpoint == sub.endpoint]
    assert len(hang_sends) == 1
    assert [s.endpoint for s, _ in sender.sent].count(other_sub.endpoint) == 1
    assert (await _get(maker, other_note)).pushed_at == NOW
    for nid in notes:  # skipped ones stay queued with the normal backoff
        n = await _get(maker, nid)
        assert n.pushed_at is None
        assert n.push_attempts == 1
        assert n.next_push_at == NOW + BACKOFF[0]
