import uuid
from typing import Annotated, Literal

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    EmailStr,
    StringConstraints,
    field_validator,
)

# Active ISO 4217 alphabetic codes. Only the codes are checked, not the currency's details.
ISO_4217_CODES = frozenset(
    """
    AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BOV BRL BSD
    BTN BWP BYN BZD CAD CDF CHE CHF CHW CLF CLP CNY COP COU CRC CUC CUP CVE CZK DJF DKK DOP
    DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR
    IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD
    MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB
    PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD
    SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD USN UYI UYU UYW UZS
    VED VES VND VUV WST XAF XAG XAU XBA XBB XBC XBD XCD XDR XOF XPD XPF XPT XSU XTS XUA XYZ
    YER ZAR ZMW ZWL
    """.split()
)


def _check_currency(value: str) -> str:
    if value not in ISO_4217_CODES:
        raise ValueError("unknown ISO 4217 currency code")
    return value


CurrencyCode = Annotated[
    str, StringConstraints(min_length=3, max_length=3), AfterValidator(_check_currency)
]
Locale = Literal["de", "en"]
Theme = Literal["system", "light", "dark"]


class AuthConfig(BaseModel):
    dev_login: bool


class LinkRequest(BaseModel):
    email: EmailStr

    @field_validator("email", mode="after")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return value.strip().lower()


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    email: str
    display_name: str
    home_currency: str
    locale: str
    theme: str


class SettingsUpdate(BaseModel):
    """PATCH /api/me body. Only the fields that are sent are changed (see exclude_unset); null is
    rejected. The defaults are never written, they match the column defaults only for readability.
    """

    model_config = ConfigDict(extra="forbid")

    display_name: Annotated[str, StringConstraints(max_length=100)] = ""
    home_currency: CurrencyCode = "EUR"
    locale: Locale = "en"
    theme: Theme = "system"
