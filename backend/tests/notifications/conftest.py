from pathlib import Path

import pytest

from rumbo.config import Settings
from tests.auth.conftest import mailer
from tests.helpers.push import vapid_keys
from tests.trips.conftest import make_actor

__all__ = ["make_actor", "mailer", "settings"]


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    public, private = vapid_keys()
    return Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="test-secret",  # type: ignore[arg-type]  # noqa: S106
        public_app_url="https://app.test",
        cookie_secure=True,
        dev_login=False,
        storage_dir=tmp_path / "storage",
        vapid_public_key=public,
        vapid_private_key=private,  # type: ignore[arg-type]
        vapid_subject="mailto:admin@example.com",
    )
