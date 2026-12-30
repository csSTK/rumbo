"""Job that sends unpushed notifications as Web Push and native push (FCM, APNs) (every 30 s).

At-most-once: a push is never sent twice, even after a crash. Each notification goes through
three steps, none of which holds a row lock while talking to the network:
1. Claim (own short transaction): select one candidate FOR UPDATE SKIP LOCKED and set
   `pushed_at = now` as the claim; commit. Concurrent runs skip claimed rows.
2. Send to all of the user's web and native subscriptions, outside any transaction. A native
   device whose platform has no configured sender is skipped (no request, not a failure).
3. Outcome (own short transaction): GONE (404/410) deletes the subscription; at least one OK
   updates `last_success_at` and keeps `pushed_at`; all GONE counts as done; otherwise (all
   failed) `pushed_at` is reset to NULL, `push_attempts` + 1 and `next_push_at` = now +
   BACKOFF[attempts - 1] (1, 5, 15, 60 min), given up after MAX_ATTEMPTS (5) failed rounds
   (`pushed_at` stays NULL, no longer a candidate).
Within one run a device that failed (e.g. a hanging endpoint at the 10 s send limit) is not tried
again for further notifications: they count as failed at once and back off as usual.
A crash between claim and outcome loses that one push, never repeats it. Devices that failed in
a round where another device got the push are not retried.

Devices: only those whose session is still valid (same rule as `current_session`, at the job's
`now`); expired ones are left for the auth cleanup and count as no device.

Candidates: `pushed_at IS NULL`, created within 24 h, `push_attempts < MAX_ATTEMPTS`,
`next_push_at` null or due. A user without subscriptions, or who muted the kind's group
(`PushMute`): the claim stands, nothing is sent and it is never retried (the in-app row stays).
A payload with
`expires_at` (reminders, train-status alerts) is not sent once that instant has passed (not
retried either); the sent push carries the time left as Web Push TTL, FCM `android.ttl` and
`apns-expiration` (at most 24 h); without it Web Push uses 24 h and FCM/APNs their defaults.
No-op when neither VAPID keys nor a native sender are configured. The job opens its own
sessions; the runner's session only holds the
per-job advisory lock for the whole run (one worker at a time). Push text is rendered in the
recipient's language; the payload carries no secrets.
"""

import asyncio
import logging
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import delete, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import Session, User
from rumbo.common.auth import session_validity_conditions
from rumbo.common.db import get_sessionmaker
from rumbo.config import get_settings
from rumbo.integrations.push import get_native_senders
from rumbo.integrations.push.base import NativePushSender, PushResult, PushSender
from rumbo.integrations.push.base import PushSubscription as SenderSubscription
from rumbo.integrations.push.hosts import is_known_push_endpoint
from rumbo.integrations.push.webpush import get_push_sender
from rumbo.jobs.runner import Job
from rumbo.notifications.models import (
    PUSH_KIND_GROUPS,
    NativePushSubscription,
    Notification,
    PushMute,
    PushSubscription,
)
from rumbo.notifications.texts import render_push

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 30
MAX_AGE = timedelta(hours=24)
BACKOFF = (timedelta(minutes=1), timedelta(minutes=5), timedelta(minutes=15), timedelta(hours=1))
MAX_ATTEMPTS = len(BACKOFF) + 1
BATCH = 50
MAX_TTL = int(MAX_AGE.total_seconds())
_GROUP_OF_KIND = {k: g for g, kinds in PUSH_KIND_GROUPS.items() for k in kinds}


def _expiry(payload: Mapping[str, Any], now: datetime) -> datetime | None:
    """The optional `expires_at` (ISO instant) a producer put in the payload; None if absent or
    unreadable (then the kind keeps the default lifetime)."""
    raw = payload.get("expires_at")
    if not isinstance(raw, str):
        return None
    try:
        value = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return value if value.tzinfo is not None else value.replace(tzinfo=now.tzinfo)


@dataclass(frozen=True)
class _Device:
    id: uuid.UUID
    endpoint: str
    p256dh: str
    auth: str
    platform: str | None = None  # None = a web subscription, else the native platform
    token: str = ""


@dataclass(frozen=True)
class _Claim:
    id: uuid.UUID
    kind: str
    payload: dict[str, Any]
    locale: str
    attempts: int
    devices: list[_Device]


async def _claim(maker: async_sessionmaker[AsyncSession], now: datetime) -> _Claim | None:
    async with maker() as session, session.begin():
        row = (
            await session.execute(
                select(Notification, User.locale)
                .join(User, User.id == Notification.user_id)
                .where(
                    Notification.pushed_at.is_(None),
                    Notification.created_at >= now - MAX_AGE,
                    Notification.push_attempts < MAX_ATTEMPTS,
                    or_(Notification.next_push_at.is_(None), Notification.next_push_at <= now),
                )
                .order_by(Notification.created_at)
                .limit(1)
                .with_for_update(of=Notification, skip_locked=True)
            )
        ).first()
        if row is None:
            return None
        notification, locale = row
        notification.pushed_at = now
        group = _GROUP_OF_KIND.get(notification.kind)
        muted = group is not None and (
            await session.scalar(
                select(PushMute.id).where(
                    PushMute.user_id == notification.user_id, PushMute.kind_group == group
                )
            )
        )
        if muted:
            # Push turned off for this kind: handled (claim stands, never retried), nothing sent.
            return _Claim(
                id=notification.id,
                kind=notification.kind,
                payload={},
                locale=locale,
                attempts=notification.push_attempts,
                devices=[],
            )
        # Only devices whose session is still valid by the rule of common/auth.current_session
        # (not expired, within the absolute session age), judged at the job's `now`.
        valid = session_validity_conditions(get_settings(), now)
        subs = (
            await session.scalars(
                select(PushSubscription)
                .join(Session, Session.id == PushSubscription.session_id)
                .where(PushSubscription.user_id == notification.user_id, *valid)
            )
        ).all()
        natives = (
            await session.scalars(
                select(NativePushSubscription)
                .join(Session, Session.id == NativePushSubscription.session_id)
                .where(NativePushSubscription.user_id == notification.user_id, *valid)
            )
        ).all()
        devices = [_Device(s.id, s.endpoint, s.p256dh, s.auth) for s in subs]
        devices += [_Device(n.id, "", "", "", n.platform, n.token) for n in natives]
        return _Claim(
            id=notification.id,
            kind=notification.kind,
            payload=dict(notification.payload),
            locale=locale,
            attempts=notification.push_attempts,
            devices=devices,
        )


async def _send_all(
    sender: PushSender | None,
    native_senders: Mapping[str, NativePushSender],
    claim: _Claim,
    now: datetime,
    failed: set[str],
) -> list[PushResult | None]:
    """One result per device; None = skipped (no sender for it), neither success nor failure.
    `failed` holds devices that failed (or timed out) earlier in this run: they are not tried
    again, the result is FAILED at once (normal backoff), so a hanging endpoint costs one send."""
    payload = render_push(claim.kind, claim.payload, claim.locale, tag=f"n-{claim.id}")
    expires_at = _expiry(claim.payload, now)
    # Seconds the push services may keep it (never negative); None keeps their defaults.
    ttl = (
        None
        if expires_at is None
        else max(0, min(MAX_TTL, int((expires_at - now).total_seconds())))
    )

    async def one(device: _Device) -> PushResult | None:
        key = f"{device.platform}:{device.token}" if device.platform else device.endpoint
        if key in failed:
            return PushResult.FAILED
        result = await send(device)
        if result is PushResult.FAILED:
            failed.add(key)
        return result

    async def send(device: _Device) -> PushResult | None:
        try:
            if device.platform is not None:
                native = native_senders.get(device.platform)
                if native is None:
                    return None
                return await native.send(
                    device.token,
                    payload["title"],
                    payload["body"],
                    payload["url"],
                    payload["tag"],
                    ttl=ttl,
                )
            if sender is None:
                return None
            if not is_known_push_endpoint(device.endpoint):
                # Saved before the allowlist existed: never POST there, drop the subscription.
                logger.warning("push subscription of an unknown service dropped")
                return PushResult.GONE
            return await sender.send(
                SenderSubscription(device.endpoint, device.p256dh, device.auth), payload, ttl=ttl
            )
        except Exception:
            logger.exception("push sender raised unexpectedly")
            return PushResult.FAILED

    return list(await asyncio.gather(*(one(d) for d in claim.devices)))


async def _record(
    maker: async_sessionmaker[AsyncSession],
    claim: _Claim,
    results: list[PushResult | None],
    now: datetime,
) -> None:
    pairs = list(zip(claim.devices, results, strict=True))
    gone = [d for d, r in pairs if r is PushResult.GONE]
    ok = [d for d, r in pairs if r is PushResult.OK]
    retry = not ok and any(r is PushResult.FAILED for r in results)
    async with maker() as session, session.begin():
        for model, native in ((PushSubscription, False), (NativePushSubscription, True)):
            gone_ids = [d.id for d in gone if (d.platform is not None) is native]
            ok_ids = [d.id for d in ok if (d.platform is not None) is native]
            if gone_ids:
                await session.execute(delete(model).where(model.id.in_(gone_ids)))
            if ok_ids:
                await session.execute(
                    update(model).where(model.id.in_(ok_ids)).values(last_success_at=now)
                )
        if retry:
            attempts = claim.attempts + 1
            if attempts >= MAX_ATTEMPTS:
                logger.warning("push for notification %s given up", claim.id)
            await session.execute(
                update(Notification)
                .where(Notification.id == claim.id)
                .values(
                    pushed_at=None,
                    push_attempts=attempts,
                    next_push_at=now + BACKOFF[attempts - 1] if attempts < MAX_ATTEMPTS else None,
                )
            )


async def deliver_pushes(
    maker: async_sessionmaker[AsyncSession],
    now: datetime,
    sender: PushSender | None,
    native_senders: Mapping[str, NativePushSender] | None = None,
) -> int:
    """Run one delivery pass (up to BATCH notifications) with the Web Push `sender` and the native
    senders per platform (None / empty = not configured). Returns the number of notifications
    handled."""
    native_senders = native_senders or {}
    if sender is None and not native_senders:
        return 0
    handled = 0
    failed: set[str] = set()  # devices that failed in this run, see _send_all
    for _ in range(BATCH):
        claim = await _claim(maker, now)
        if claim is None:
            break
        handled += 1
        if not claim.devices:
            continue
        expires_at = _expiry(claim.payload, now)
        if expires_at is not None and expires_at <= now:
            continue  # time-critical and too late: handled (claim stands), never sent
        results = await _send_all(sender, native_senders, claim, now, failed)
        await _record(maker, claim, results, now)
    return handled


async def run_push_delivery(session: AsyncSession, now: datetime) -> int:
    # `session` only holds the runner's advisory lock; the work uses its own short transactions.
    settings = get_settings()
    sender = get_push_sender(settings)
    native_senders: dict[str, NativePushSender] = {
        k: v for k, v in get_native_senders(settings).items()
    }
    if sender is None and not native_senders:
        return 0
    try:
        return await deliver_pushes(get_sessionmaker(), now, sender, native_senders)
    finally:
        if sender is not None:
            await sender.aclose()
        for native in native_senders.values():
            await native.aclose()


JOB = Job(name="push_delivery", func=run_push_delivery, interval_seconds=INTERVAL_SECONDS)
