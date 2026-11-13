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
    async def send(self, subscription: PushSubscription, payload: dict[str, Any]) -> PushResult:
        """Encrypt and deliver ``payload`` (JSON-serialised); never raises."""

    @abstractmethod
    async def aclose(self) -> None: ...
