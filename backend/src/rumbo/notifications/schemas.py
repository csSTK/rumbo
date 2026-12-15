import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class PushPublicKey(BaseModel):
    configured: bool
    public_key: str | None


class PushKeys(BaseModel):
    p256dh: str = Field(min_length=1, max_length=256)
    auth: str = Field(min_length=1, max_length=256)


class PushSubscriptionIn(BaseModel):
    """The shape of `PushSubscription.toJSON()` in the browser."""

    endpoint: str = Field(min_length=1, max_length=2048)
    keys: PushKeys


class PushSubscriptionDelete(BaseModel):
    endpoint: str = Field(min_length=1, max_length=2048)


class PushSubscriptionOut(BaseModel):
    """Never echoes the endpoint or keys back."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    created_at: datetime
    last_success_at: datetime | None


class NotificationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    kind: str
    trip_id: uuid.UUID | None
    payload: dict[str, Any]
    read_at: datetime | None
    created_at: datetime


class NotificationPage(BaseModel):
    items: list[NotificationOut]
    unread_count: int
    has_more: bool


PushGroup = Literal[
    "train_status",
    "booking_import",
    "settle_up",
    "document_expiry",
    "poll_closed",
    "trip_invite",
    "reminders",
]


class PushPreference(BaseModel):
    group: PushGroup
    enabled: bool


class PushPreferences(BaseModel):
    items: list[PushPreference]


class PushPreferencesUpdate(BaseModel):
    """Only the groups listed are changed."""

    items: list[PushPreference] = Field(max_length=20)
