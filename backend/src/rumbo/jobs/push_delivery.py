"""Job that sends unpushed notifications as Web Push (every 30 s).

At-most-once: a push is never sent twice, even after a crash. Each notification goes through
three steps, none of which holds a row lock while talking to the network:
1. Claim (own short transaction): select one candidate FOR UPDATE SKIP LOCKED and set
   `pushed_at = now` as the claim; commit. Concurrent runs skip claimed rows.
2. Send to all of the user's subscriptions, outside any transaction.
3. Outcome (own short transaction): GONE (404/410) deletes the subscription; at least one OK
   updates `last_success_at` and keeps `pushed_at`; all GONE counts as done; otherwise (all
   failed) `pushed_at` is reset to NULL, `push_attempts` + 1 and `next_push_at` = now +
   BACKOFF[attempts - 1] (1, 5, 15, 60 min), given up after MAX_ATTEMPTS (5) failed rounds
   (`pushed_at` stays NULL, no longer a candidate).
A crash between claim and outcome loses that one push, never repeats it. Devices that failed in
a round where another device got the push are not retried.

Candidates: `pushed_at IS NULL`, created within 24 h, `push_attempts < MAX_ATTEMPTS`,
`next_push_at` null or due. A user without subscriptions, or who muted the kind's group
(`PushMute`): the claim stands, nothing is sent and it is never retried (the in-app row stays).
No-op without VAPID keys. The job opens its own sessions; the runner's session only holds the
per-job advisory lock for the whole run (one worker at a time). Push text is rendered in the
recipient's language; the payload carries no secrets.
"""

import asyncio
import logging
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import delete, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.common.db import get_sessionmaker
from rumbo.config import get_settings
from rumbo.integrations.push.base import PushResult, PushSender
from rumbo.integrations.push.base import PushSubscription as SenderSubscription
from rumbo.integrations.push.hosts import is_known_push_endpoint
from rumbo.integrations.push.webpush import get_push_sender
from rumbo.jobs.runner import Job
from rumbo.notifications.models import (
    PUSH_KIND_GROUPS,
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
_GROUP_OF_KIND = {k: g for g, kinds in PUSH_KIND_GROUPS.items() for k in kinds}


@dataclass(frozen=True)
class _Device:
    id: uuid.UUID
    endpoint: str
    p256dh: str
    auth: str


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
        subs = (
            await session.scalars(
                select(PushSubscription).where(PushSubscription.user_id == notification.user_id)
            )
        ).all()
        return _Claim(
            id=notification.id,
            kind=notification.kind,
            payload=dict(notification.payload),
            locale=locale,
            attempts=notification.push_attempts,
            devices=[_Device(s.id, s.endpoint, s.p256dh, s.auth) for s in subs],
        )


async def _send_all(sender: PushSender, claim: _Claim) -> list[PushResult]:
    payload = render_push(claim.kind, claim.payload, claim.locale, tag=f"n-{claim.id}")

    async def one(device: _Device) -> PushResult:
        if not is_known_push_endpoint(device.endpoint):
            # Saved before the allowlist existed: never POST there, drop the subscription.
            logger.warning("push subscription of an unknown service dropped")
            return PushResult.GONE
        try:
            return await sender.send(
                SenderSubscription(device.endpoint, device.p256dh, device.auth), payload
            )
        except Exception:
            logger.exception("push sender raised unexpectedly")
            return PushResult.FAILED

    return list(await asyncio.gather(*(one(d) for d in claim.devices)))


async def _record(
    maker: async_sessionmaker[AsyncSession],
    claim: _Claim,
    results: list[PushResult],
    now: datetime,
) -> None:
    gone = [d.id for d, r in zip(claim.devices, results, strict=True) if r is PushResult.GONE]
    ok = [d.id for d, r in zip(claim.devices, results, strict=True) if r is PushResult.OK]
    retry = not ok and any(r is PushResult.FAILED for r in results)
    async with maker() as session, session.begin():
        if gone:
            await session.execute(delete(PushSubscription).where(PushSubscription.id.in_(gone)))
        if ok:
            await session.execute(
                update(PushSubscription)
                .where(PushSubscription.id.in_(ok))
                .values(last_success_at=now)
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
    maker: async_sessionmaker[AsyncSession], now: datetime, sender: PushSender | None
) -> int:
    """Run one delivery pass (up to BATCH notifications) with `sender` (None = push not
    configured). Returns the number of notifications handled."""
    if sender is None:
        return 0
    handled = 0
    for _ in range(BATCH):
        claim = await _claim(maker, now)
        if claim is None:
            break
        handled += 1
        if not claim.devices:
            continue
        results = await _send_all(sender, claim)
        await _record(maker, claim, results, now)
    return handled


async def run_push_delivery(session: AsyncSession, now: datetime) -> int:
    # `session` only holds the runner's advisory lock; the work uses its own short transactions.
    sender = get_push_sender(get_settings())
    if sender is None:
        return 0
    try:
        return await deliver_pushes(get_sessionmaker(), now, sender)
    finally:
        await sender.aclose()


JOB = Job(name="push_delivery", func=run_push_delivery, interval_seconds=INTERVAL_SECONDS)
