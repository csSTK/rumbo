from pathlib import Path

import pytest

from rumbo.config import Settings
from tests.auth.conftest import mailer
from tests.trips.conftest import make_actor

__all__ = ["make_actor", "mailer", "settings"]


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="test-secret",  # type: ignore[arg-type]  # noqa: S106
        public_app_url="https://app.test",
        cookie_secure=True,
        dev_login=False,
        storage_dir=tmp_path / "storage",
        document_max_bytes=1000,
    )


@pytest.fixture(autouse=True)
def _fresh_cipher(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):  # type: ignore[no-untyped-def]
    from rumbo.common.crypto import get_cipher
    from rumbo.config import get_settings

    monkeypatch.setenv("RUMBO_SECRET_KEY", "test-secret")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://x:x@localhost/x")
    monkeypatch.setenv("RUMBO_STORAGE_DIR", str(tmp_path / "env-storage"))
    get_settings.cache_clear()
    get_cipher.cache_clear()
    yield
    get_cipher.cache_clear()
    get_settings.cache_clear()
