"""Fake Web Push sender and VAPID test keys."""

import base64
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from cryptography.hazmat.primitives import serialization
from py_vapid import Vapid
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session
from rumbo.integrations.push.base import PushResult, PushSender, PushSubscription


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def vapid_keys() -> tuple[str, str]:
    """(public, private) as base64url, the format the settings expect."""
    v = Vapid()
    v.generate_keys()
    pub = v.public_key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    priv = v.private_key.private_numbers().private_value.to_bytes(32, "big")
    return _b64(pub), _b64(priv)


class FakePushSender(PushSender):
    """Records every send; `results` maps an endpoint to its result (default OK)."""

    def __init__(self, results: dict[str, PushResult] | None = None) -> None:
        self.results = results or {}
        self.default = PushResult.OK
        self.sent: list[tuple[PushSubscription, dict[str, Any]]] = []
        self.ttls: list[int | None] = []
        self.closed = False

    @property
    def public_key(self) -> str:
        return "fake-public-key"

    async def send(
        self, subscription: PushSubscription, payload: dict[str, Any], ttl: int | None = None
    ) -> PushResult:
        self.sent.append((subscription, payload))
        self.ttls.append(ttl)
        return self.results.get(subscription.endpoint, self.default)

    async def aclose(self) -> None:
        self.closed = True


async def login_session_id(db: AsyncSession, user_id: uuid.UUID) -> uuid.UUID:
    """Insert a login session of `user_id` (flushed, not committed) and return its id: web push
    subscriptions are bound to one."""
    session = Session(
        user_id=user_id,
        session_hash=uuid.uuid4().hex + uuid.uuid4().hex,
        expires_at=datetime.now(UTC) + timedelta(days=30),
    )
    db.add(session)
    await db.flush()
    return session.id
