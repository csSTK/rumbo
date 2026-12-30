"""Request and response models of the calendar account API. Only the hint ever leaves the server."""

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr

ProviderName = Literal["google", "caldav"]
AccountStatus = Literal["active", "reconnect_needed", "disconnecting"]


class CalendarAccountOut(BaseModel):
    """The caller's connected calendar (provider, hint and status are null without one)."""

    provider: ProviderName | None
    hint: str | None
    status: AccountStatus | None
    providers_available: list[ProviderName]


class GoogleStartOut(BaseModel):
    authorization_url: str


class CalDavConnectIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(min_length=1, max_length=2048)
    username: str = Field(min_length=1, max_length=255)
    # An app password; never stored in plain text, logged or returned.
    password: SecretStr = Field(min_length=1, max_length=512)


class CalendarInfoOut(BaseModel):
    id: str
    name: str
    primary: bool
    writable: bool
    timezone: str | None


class CalendarLinkIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    calendar_id: str = Field(min_length=1, max_length=2048)


class CalendarLinkOut(BaseModel):
    """The caller's own link of one trip; everything but `enabled` is null without one.

    `status` is `removing` while the push job still deletes the events of a disabled link.
    `error` says why the jobs cannot sync the link (the calendar is gone, or the provider keeps
    failing); they retry after a growing wait and a success clears it.
    """

    enabled: bool
    calendar_id: str | None = None
    calendar_name: str | None = None
    status: Literal["active", "removing"] | None = None
    last_pushed_at: datetime | None = None
    last_pulled_at: datetime | None = None
    error: Literal["calendar_gone", "provider_error", "calendar_read_only"] | None = None


class CalendarItemOut(BaseModel):
    """One thing the pull job left for the caller to look at: a stop event removed in the
    calendar (`state` pending_removal) or a note that a change was reverted. Ids only, no event
    content; `day_id`, `stop_id` and `booking_id` let the day view show it where it belongs."""

    id: uuid.UUID
    subject_kind: Literal["day", "stop", "booking", "lodging_in", "lodging_out"]
    state: Literal["synced", "pending_removal", "delete_remote"]
    note_code: Literal["readonly_reverted", "other_date_reverted", "viewer_reverted"] | None
    note_at: datetime | None
    day_id: uuid.UUID | None
    stop_id: uuid.UUID | None
    booking_id: uuid.UUID | None
