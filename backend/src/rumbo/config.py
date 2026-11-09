from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

# The single dev .env lives at the repo root (shared with docker compose);
# backend/.env is an optional override. Paths are absolute, so cwd doesn't matter.
BACKEND_DIR = Path(__file__).resolve().parents[2]
REPO_ROOT_ENV_FILE = BACKEND_DIR.parent / ".env"
BACKEND_ENV_FILE = BACKEND_DIR / ".env"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(REPO_ROOT_ENV_FILE, BACKEND_ENV_FILE), extra="ignore", populate_by_name=True
    )

    database_url: str = Field(validation_alias="DATABASE_URL")
    secret_key: SecretStr = Field(validation_alias="RUMBO_SECRET_KEY")

    # Public URL of the app (magic links and post-login redirects point here).
    public_app_url: str = Field(default="http://localhost:5173", validation_alias="PUBLIC_APP_URL")
    # Session/CSRF cookies are Secure; only switch off for plain-http local dev.
    cookie_secure: bool = Field(default=True, validation_alias="RUMBO_COOKIE_SECURE")

    # Outgoing mail (Mailpit in dev: localhost:1025, no TLS, no auth).
    smtp_host: str = Field(default="localhost", validation_alias="SMTP_HOST")
    smtp_port: int = Field(default=1025, validation_alias="SMTP_PORT")
    smtp_user: str | None = Field(default=None, validation_alias="SMTP_USER")
    smtp_password: SecretStr | None = Field(default=None, validation_alias="SMTP_PASSWORD")
    smtp_from: str = Field(default="Rumbo <login@rumbo.localhost>", validation_alias="SMTP_FROM")
    smtp_tls: Literal["none", "starttls", "tls"] = Field(
        default="none", validation_alias="SMTP_TLS"
    )

    # MapTiler key for place search (server-side only; never sent to the client).
    maptiler_key: SecretStr | None = Field(default=None, validation_alias="MAPTILER_KEY")

    # OpenRouteService key for drive times and route geometry (server-side only).
    ors_key: SecretStr | None = Field(default=None, validation_alias="ORS_KEY")

    # Allow AI provider base URLs that resolve to private/loopback addresses (e.g. a
    # local Ollama on the same host). Off by default (SSRF protection).
    ai_allow_private_urls: bool = Field(
        default=False, validation_alias="RUMBO_AI_ALLOW_PRIVATE_URLS"
    )

    # Daily AI limits per user (UTC day). They only guard against runaway loops and abuse;
    # the user pays for their own key.
    ai_daily_limit_drafts: int = Field(default=30, ge=0, validation_alias="RUMBO_AI_LIMIT_DRAFTS")
    ai_daily_limit_extractions: int = Field(
        default=100, ge=0, validation_alias="RUMBO_AI_LIMIT_EXTRACTIONS"
    )
    ai_daily_limit_chat: int = Field(default=200, ge=0, validation_alias="RUMBO_AI_LIMIT_CHAT")
    ai_daily_limit_feasibility_text: int = Field(
        default=100, ge=0, validation_alias="RUMBO_AI_LIMIT_FEASIBILITY_TEXT"
    )


@lru_cache
def get_settings() -> Settings:
    return Settings()
