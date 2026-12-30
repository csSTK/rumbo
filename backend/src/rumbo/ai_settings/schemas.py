from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

Provider = Literal["anthropic", "openai_compatible", "gemini"]
ProviderStatus = Literal["not_set", "valid", "invalid"]
Feature = Literal[
    "draft",
    "repair",
    "feasibility_text",
    "extraction",
    "chat",
    "reflow",
    "hints",
    "import",
    "packing",
]


class ProviderConfigIn(BaseModel):
    # None keeps the stored key of this provider (model/base URL change); never shown (repr=False)
    api_key: str | None = Field(default=None, repr=False)
    base_url: str | None = None
    model: str | None = None

    @field_validator("api_key")
    @classmethod
    def _key_not_empty(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        # An empty Gemini key would make google-genai fall back to the server's env key.
        if not v:
            raise ValueError("API key must not be empty")
        return v

    @field_validator("base_url", "model")
    @classmethod
    def _blank_is_none(cls, v: str | None) -> str | None:
        v = v.strip() if v else v
        return v or None


class ProviderOut(BaseModel):
    provider: Provider
    status: ProviderStatus
    hint: str | None = None
    base_url: str | None = None
    model: str | None = None
    default_model: str | None = None  # what the API uses when no model is given
    verified_at: datetime | None = None


class AiSettingsOut(BaseModel):
    active_provider: Provider | None
    providers: list[ProviderOut]
    web_search_enabled: bool = False
    # True when the active provider (and endpoint) can search the web; False without a provider.
    web_search_supported: bool = False


class WebSearchIn(BaseModel):
    enabled: bool


class ActiveProviderIn(BaseModel):
    provider: Provider | None


class FeatureUsage(BaseModel):
    feature: Feature
    calls: int
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    web_searches: int = 0


class UsageTotals(BaseModel):
    calls: int
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    web_searches: int = 0


class UsageSummary(BaseModel):
    days: int
    by_feature: list[FeatureUsage]
    totals: UsageTotals
