import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    EmailStr,
    StringConstraints,
    field_validator,
)

from rumbo.common.currency import ISO_4217_ACTIVE_CODES
from rumbo.common.locales import Locale
from rumbo.integrations.zone_countries import ZONE_COUNTRY


def _check_currency(value: str) -> str:
    if value not in ISO_4217_ACTIVE_CODES:
        raise ValueError("unknown ISO 4217 currency code")
    return value


CurrencyCode = Annotated[
    str, StringConstraints(min_length=3, max_length=3), AfterValidator(_check_currency)
]


_HOME_COUNTRIES = frozenset(ZONE_COUNTRY.values()) - {"ZZ"}


def _check_country(value: str) -> str:
    # Uppercase ISO alpha-2 only: lowercase is rejected, not normalised.
    if value not in _HOME_COUNTRIES:
        raise ValueError("unknown ISO 3166-1 country code")
    return value


CountryCode = Annotated[
    str, StringConstraints(min_length=2, max_length=2), AfterValidator(_check_country)
]
Theme = Literal["system", "light", "dark"]


class AuthConfig(BaseModel):
    dev_login: bool
    # Public transport plans for city trips are on (TRANSIT_CONTACT set); the sources page is
    # shown as attribution.
    transit_plans: bool
    transit_sources_url: str


class LinkRequest(BaseModel):
    # Mail language for an address without an account; existing users keep users.locale.
    locale: Locale | None = None
    email: EmailStr

    @field_validator("email", mode="after")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return value.strip().lower()


class VerifyRequest(BaseModel):
    token: Annotated[str, StringConstraints(min_length=1, max_length=512)]
    # Sign this browser in even though another device requested the link.
    force: bool = False


class CodeRequest(BaseModel):
    code: Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^\d{6}$")]


class CodeOut(BaseModel):
    """The link was opened on another device: this code signs in the requesting device."""

    status: Literal["code"] = "code"
    code: str
    device_hint: str | None
    requested_at: datetime


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    email: str
    display_name: str
    home_currency: str
    locale: str
    locale_auto: bool
    theme: str
    home_country: str | None


class SettingsUpdate(BaseModel):
    """PATCH /api/me body. Only the fields that are sent are changed (see exclude_unset); null is
    rejected, except for home_country (null clears it). The defaults are never written, they
    match the column defaults only for readability.
    """

    model_config = ConfigDict(extra="forbid")

    display_name: Annotated[str, StringConstraints(max_length=100)] = ""
    home_currency: CurrencyCode = "EUR"
    locale: Locale = "en"
    locale_auto: bool = True
    theme: Theme = "system"
    home_country: CountryCode | None = None
