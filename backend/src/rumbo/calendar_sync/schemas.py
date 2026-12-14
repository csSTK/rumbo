"""Request and response models of the calendar account API. Only the hint ever leaves the server."""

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
