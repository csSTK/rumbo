from functools import lru_cache
from pathlib import Path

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


@lru_cache
def get_settings() -> Settings:
    return Settings()
