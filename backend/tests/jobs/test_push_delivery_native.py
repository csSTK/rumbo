"""Native (FCM/APNs) delivery in the push delivery job, with fake senders at the integrations
boundary. Committed data through the `maker` fixture (see test_push_delivery.py)."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import Session, User
from rumbo.integrations.push.base import NativePushSender, PushResult
from rumbo.jobs import push_delivery
from rumbo.jobs.push_delivery import BACKOFF, deliver_pushes
from rumbo.notifications.models import (
    PUSH_KIND_GROUPS,
    NativePushSubscription,
    Notification,
    PushMute,
    PushSubscription,
)
from tests.helpers.push import FakePushSender, login_session_id

Maker = async_sessionmaker[AsyncSession]
NOW = datetime(2026, 11, 13, 12, tzinfo=UTC)
EP = "https://fcm.googleapis.com/fcm/send/"


class FakeNativeSender(NativePushSender):
    def __init__(self, results: dict[str, PushResult] | None = None, raises: bool = False) -> None:
        self.results = results or {}
        self.raises = raises
        self.sent: list[tuple[str, str, str, str, str]] = []
        self.ttls: list[int | None] = []
        self.closed = False

    async def send(
        self, token: str, title: str, body: str, url: str, tag: str, ttl: int | None = None
    ) -> PushResult:
        self.sent.append((token, title, body, url, tag))
        self.ttls.append(ttl)
        if self.raises:
            raise RuntimeError("boom")
        return self.results.get(token, PushResult.OK)

    async def aclose(self) -> None:
        self.closed = True


async def _user(maker: Maker, locale: str = "en") -> User:
    async with maker() as s:
        user = User(email=f"inb-nat-{uuid.uuid4().hex[:10]}@example.com", locale=locale)
        s.add(user)
        await s.commit()
        return user


async def _native(maker: Maker, user: User, platform: str) -> str:
    async with maker() as s:
        session = Session(
            user_id=user.id,
            session_hash=uuid.uuid4().hex + uuid.uuid4().hex,
            expires_at=NOW + timedelta(days=30),
        )
        s.add(session)
        await s.flush()
        token = f"tok-{platform}-{uuid.uuid4().hex[:8]}"
        s.add(
            NativePushSubscription(
                user_id=user.id, session_id=session.id, platform=platform, token=token
            )
        )
        await s.commit()
        return token


async def _web(maker: Maker, user: User) -> str:
    async with maker() as s:
        endpoint = f"{EP}{uuid.uuid4().hex[:8]}"
        s.add(
            PushSubscription(
                user_id=user.id,
                session_id=await login_session_id(s, user.id),
                endpoint=endpoint,
                p256dh="p",
                auth="a",
            )
        )
        await s.commit()
        return endpoint


async def _note(maker: Maker, user: User, kind: str = "document_expiring") -> uuid.UUID:
    async with maker() as s:
        n = Notification(
            user_id=user.id,
            kind=kind,
            payload={"url": "/documents", "kind": "passport", "date": "2027-01-01"},
            created_at=NOW,
        )
        s.add(n)
        await s.commit()
        return n.id


async def _get(maker: Maker, nid: uuid.UUID) -> Notification:
    async with maker() as s:
        return await s.get_one(Notification, nid)


async def _tokens(maker: Maker, user: User) -> dict[str, datetime | None]:
    async with maker() as s:
        rows = await s.execute(
            select(NativePushSubscription.token, NativePushSubscription.last_success_at).where(
                NativePushSubscription.user_id == user.id
            )
        )
        return {t: ts for t, ts in rows.all()}


async def test_native_only_user_gets_push_on_android_and_ios(maker: Maker) -> None:
    user = await _user(maker, "de")
    a, i = await _native(maker, user, "android"), await _native(maker, user, "ios")
    nid = await _note(maker, user)
    fcm, apns = FakeNativeSender(), FakeNativeSender()
    handled = await deliver_pushes(maker, NOW, None, {"android": fcm, "ios": apns})
    assert handled == 1
    assert [s[0] for s in fcm.sent] == [a] and [s[0] for s in apns.sent] == [i]
    _, title, body, url, tag = fcm.sent[0]
    assert title and "Reisepass" in body and "01.01.2027" in body
    assert url == "/documents" and tag == f"n-{nid}"
    assert apns.sent[0][1:] == fcm.sent[0][1:]
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0
    assert all(ts == NOW for ts in (await _tokens(maker, user)).values())


async def test_no_senders_at_all_is_a_noop(maker: Maker) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    nid = await _note(maker, user)
    assert await deliver_pushes(maker, NOW, None, {}) == 0
    assert await deliver_pushes(maker, NOW, None) == 0
    assert (await _get(maker, nid)).pushed_at is None


async def test_run_job_with_native_only_config_is_not_a_noop(
    maker: Maker, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    nid = await _note(maker, user)
    fcm = FakeNativeSender()
    monkeypatch.setattr(push_delivery, "get_push_sender", lambda _s: None)
    monkeypatch.setattr(push_delivery, "get_native_senders", lambda _s: {"android": fcm})
    monkeypatch.setattr(push_delivery, "get_sessionmaker", lambda: maker)
    async with maker() as s:
        assert await push_delivery.run_push_delivery(s, NOW) >= 1
    assert len(fcm.sent) == 1 and fcm.closed
    assert (await _get(maker, nid)).pushed_at == NOW


async def test_run_job_without_any_sender_is_a_noop(
    maker: Maker, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    nid = await _note(maker, user)
    monkeypatch.setattr(push_delivery, "get_push_sender", lambda _s: None)
    monkeypatch.setattr(push_delivery, "get_native_senders", lambda _s: {})
    async with maker() as s:
        assert await push_delivery.run_push_delivery(s, NOW) == 0
    assert (await _get(maker, nid)).pushed_at is None


async def test_run_job_closes_all_senders(maker: Maker, monkeypatch: pytest.MonkeyPatch) -> None:
    web, fcm = FakePushSender(), FakeNativeSender()
    monkeypatch.setattr(push_delivery, "get_push_sender", lambda _s: web)
    monkeypatch.setattr(push_delivery, "get_native_senders", lambda _s: {"android": fcm})
    monkeypatch.setattr(push_delivery, "get_sessionmaker", lambda: maker)
    async with maker() as s:
        await push_delivery.run_push_delivery(s, NOW)
    assert web.closed and fcm.closed


async def test_platform_without_sender_gets_no_request_and_is_not_failed(maker: Maker) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    await _native(maker, user, "ios")
    nid = await _note(maker, user)
    fcm = FakeNativeSender()
    web = FakePushSender()
    assert await deliver_pushes(maker, NOW, web, {"android": fcm}) == 1
    assert len(fcm.sent) == 1 and web.sent == []
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0


async def test_native_rows_without_credentials_get_no_request_but_twin_with_credentials_does(
    maker: Maker,
) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    web = FakePushSender()
    await _web(maker, user)
    n1 = await _note(maker, user)
    # Web configured, native not: the native row is untouched, the notification is handled.
    assert await deliver_pushes(maker, NOW, web, {}) == 1
    assert len(web.sent) == 1
    assert (await _get(maker, n1)).pushed_at == NOW
    # Twin: same rows, credentials set -> the fake native sender is called.
    n2 = await _note(maker, user)
    fcm = FakeNativeSender()
    assert await deliver_pushes(maker, NOW, web, {"android": fcm}) == 1
    assert len(fcm.sent) == 1
    assert (await _get(maker, n2)).pushed_at == NOW


async def test_web_only_behaviour_unchanged_with_no_native_senders(maker: Maker) -> None:
    user = await _user(maker)
    ep = await _web(maker, user)
    await _native(maker, user, "ios")
    await _note(maker, user)
    web = FakePushSender()
    assert await deliver_pushes(maker, NOW, web, {}) == 1
    assert [s.endpoint for s, _ in web.sent] == [ep]


async def test_user_without_a_native_row_gets_nothing_on_native(maker: Maker) -> None:
    owner, other = await _user(maker), await _user(maker)
    await _native(maker, owner, "android")
    nid = await _note(maker, other)
    fcm = FakeNativeSender()
    assert await deliver_pushes(maker, NOW, None, {"android": fcm}) == 1
    assert fcm.sent == []
    assert (await _get(maker, nid)).pushed_at == NOW


@pytest.mark.parametrize(
    "kind", [k for g in ("reminders", "train_status", "trip_invite") for k in PUSH_KIND_GROUPS[g]]
)
async def test_muted_group_sends_nothing_to_web_or_native_and_is_not_retried(
    maker: Maker, kind: str
) -> None:
    user = await _user(maker)
    group = next(g for g, ks in PUSH_KIND_GROUPS.items() if kind in ks)
    async with maker() as s:
        s.add(PushMute(user_id=user.id, kind_group=group))
        await s.commit()
    await _web(maker, user)
    await _native(maker, user, "android")
    await _native(maker, user, "ios")
    nid = await _note(maker, user, kind)
    web, fcm, apns = FakePushSender(), FakeNativeSender(), FakeNativeSender()
    assert await deliver_pushes(maker, NOW, web, {"android": fcm, "ios": apns}) == 1
    assert web.sent == [] and fcm.sent == [] and apns.sent == []
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0
    assert await deliver_pushes(maker, NOW + timedelta(hours=1), web, {"android": fcm}) == 0


async def test_gone_deletes_only_that_native_row_and_failed_keeps_it(maker: Maker) -> None:
    user = await _user(maker)
    gone = await _native(maker, user, "android")
    failed = await _native(maker, user, "android")
    ok = await _native(maker, user, "android")
    await _note(maker, user)
    fcm = FakeNativeSender({gone: PushResult.GONE, failed: PushResult.FAILED})
    await deliver_pushes(maker, NOW, None, {"android": fcm})
    tokens = await _tokens(maker, user)
    assert set(tokens) == {failed, ok}
    assert tokens[ok] == NOW and tokens[failed] is None


async def test_web_ok_and_native_failed_is_done_without_retry(maker: Maker) -> None:
    user = await _user(maker)
    await _web(maker, user)
    tok = await _native(maker, user, "android")
    nid = await _note(maker, user)
    fcm = FakeNativeSender({tok: PushResult.FAILED})
    await deliver_pushes(maker, NOW, FakePushSender(), {"android": fcm})
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0 and n.next_push_at is None
    assert tok in await _tokens(maker, user)


async def test_native_only_all_failed_resets_claim_and_backs_off(maker: Maker) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    await _native(maker, user, "ios")
    nid = await _note(maker, user)
    fcm = FakeNativeSender(raises=True)
    apns = FakeNativeSender(raises=True)
    await deliver_pushes(maker, NOW, None, {"android": fcm, "ios": apns})
    n = await _get(maker, nid)
    assert n.pushed_at is None and n.push_attempts == 1
    assert n.next_push_at == NOW + BACKOFF[0]
    assert len(await _tokens(maker, user)) == 2
    # Not due yet: nothing is sent again.
    assert await deliver_pushes(maker, NOW + timedelta(seconds=30), None, {"android": fcm}) == 0
    assert len(fcm.sent) == 1


async def test_failed_native_with_all_web_gone_retries(maker: Maker) -> None:
    user = await _user(maker)
    ep = await _web(maker, user)
    tok = await _native(maker, user, "android")
    nid = await _note(maker, user)
    web = FakePushSender({ep: PushResult.GONE})
    await deliver_pushes(maker, NOW, web, {"android": FakeNativeSender({tok: PushResult.FAILED})})
    n = await _get(maker, nid)
    assert n.pushed_at is None and n.push_attempts == 1


async def test_native_all_gone_counts_as_done(maker: Maker) -> None:
    user = await _user(maker)
    tok = await _native(maker, user, "ios")
    nid = await _note(maker, user)
    await deliver_pushes(maker, NOW, None, {"ios": FakeNativeSender({tok: PushResult.GONE})})
    n = await _get(maker, nid)
    assert n.pushed_at == NOW and n.push_attempts == 0
    assert await _tokens(maker, user) == {}


async def test_native_sent_at_most_once_per_device(maker: Maker) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    await _note(maker, user)
    fcm = FakeNativeSender()
    await deliver_pushes(maker, NOW, None, {"android": fcm})
    await deliver_pushes(maker, NOW + timedelta(hours=1), None, {"android": fcm})
    assert len(fcm.sent) == 1


async def _dead_session(
    maker: Maker, user: User, *, expires_in: timedelta, created_ago: timedelta = timedelta(0)
) -> uuid.UUID:
    async with maker() as s:
        session = Session(
            user_id=user.id,
            session_hash=uuid.uuid4().hex + uuid.uuid4().hex,
            expires_at=NOW + expires_in,
            created_at=NOW - created_ago,
        )
        s.add(session)
        await s.commit()
        return session.id


async def _devices_on(
    maker: Maker, user: User, session_id: uuid.UUID, platform: str = "android"
) -> tuple[str, str]:
    async with maker() as s:
        endpoint = f"{EP}{uuid.uuid4().hex[:8]}"
        token = f"tok-{uuid.uuid4().hex[:8]}"
        s.add(
            PushSubscription(
                user_id=user.id, session_id=session_id, endpoint=endpoint, p256dh="p", auth="a"
            )
        )
        s.add(
            NativePushSubscription(
                user_id=user.id, session_id=session_id, platform=platform, token=token
            )
        )
        await s.commit()
        return endpoint, token


@pytest.mark.parametrize(
    ("expires_in", "created_ago"),
    [
        (timedelta(0), timedelta(0)),  # expires exactly now
        (-timedelta(minutes=1), timedelta(days=1)),  # expired but not cleaned up yet
        (timedelta(days=5), timedelta(days=3650)),  # past the absolute session age
    ],
)
async def test_devices_of_a_dead_session_get_nothing_and_the_notification_is_done(
    maker: Maker, expires_in: timedelta, created_ago: timedelta
) -> None:
    user = await _user(maker)
    sid = await _dead_session(maker, user, expires_in=expires_in, created_ago=created_ago)
    endpoint, token = await _devices_on(maker, user, sid)
    nid = await _note(maker, user)
    web, native = FakePushSender(), FakeNativeSender()

    handled = await deliver_pushes(maker, NOW, web, {"android": native})

    assert handled == 1
    assert web.sent == [] and native.sent == []
    n = await _get(maker, nid)
    # Same end state as a user without devices: claimed, never retried.
    assert n.pushed_at == NOW and n.push_attempts == 0 and n.next_push_at is None
    assert await _tokens(maker, user) == {token: None}
    async with maker() as s:
        assert await s.scalar(
            select(PushSubscription.id).where(PushSubscription.endpoint == endpoint)
        )


async def test_only_devices_with_a_valid_session_are_sent_to(maker: Maker) -> None:
    user = await _user(maker)
    dead = await _dead_session(maker, user, expires_in=-timedelta(hours=1))
    await _devices_on(maker, user, dead)
    live_token = await _native(maker, user, "android")
    live_endpoint = await _web(maker, user)
    nid = await _note(maker, user)
    web, native = FakePushSender(), FakeNativeSender()

    await deliver_pushes(maker, NOW, web, {"android": native})

    assert [s.endpoint for s, _ in web.sent] == [live_endpoint]
    assert [t[0] for t in native.sent] == [live_token]
    assert (await _get(maker, nid)).pushed_at == NOW


async def test_native_senders_get_the_ttl_and_skip_the_expired(maker: Maker) -> None:
    user = await _user(maker)
    await _native(maker, user, "android")
    async with maker() as s:
        for delta in (timedelta(minutes=30), timedelta(minutes=-1)):
            s.add(
                Notification(
                    user_id=user.id,
                    kind="time_to_leave",
                    payload={"url": "/x", "expires_at": (NOW + delta).isoformat()},
                    created_at=NOW,
                )
            )
        await s.commit()
    android = FakeNativeSender()
    await deliver_pushes(maker, NOW, None, {"android": android})
    assert android.ttls == [1800]
