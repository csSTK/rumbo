"""Web Push sender interface: provider-neutral types, no feature imports."""

import enum
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True, slots=True)
class PushSubscription:
    """A browser push subscription (PushManager.subscribe). Never logged."""

    endpoint: str = field(repr=False)
    p256dh: str = field(repr=False)
    auth: str = field(repr=False)


class PushResult(enum.Enum):
    OK = "ok"
    GONE = "gone"  # 404/410: the subscription is dead, delete it
    FAILED = "failed"  # transient or refused; keep the subscription


class PushSender(ABC):
    @property
    @abstractmethod
    def public_key(self) -> str:
        """The public VAPID key (base64url) the browser subscribes with."""

    @abstractmethod
    async def send(
        self, subscription: PushSubscription, payload: dict[str, Any], ttl: int | None = None
    ) -> PushResult:
        """Encrypt and deliver ``payload`` (JSON-serialised); never raises. ``ttl`` is how many
        seconds the service may keep an undelivered message (None = the sender's default)."""

    @abstractmethod
    async def aclose(self) -> None: ...


class NativePushSender(ABC):
    """Delivers one notification to a native app install (FCM for Android, APNs for iOS)."""

    @abstractmethod
    async def send(
        self, token: str, title: str, body: str, url: str, tag: str, ttl: int | None = None
    ) -> PushResult:
        """Deliver to a device token; never raises. ``url`` is an app path, ``tag`` collapses
        repeats of the same notification, ``ttl`` is how many seconds the service may keep an
        undelivered message (None = the platform default)."""

    @abstractmethod
    async def aclose(self) -> None: ...
