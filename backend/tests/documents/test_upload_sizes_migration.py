import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run

_COLUMNS = (
    "SELECT table_name || '.' || column_name FROM information_schema.columns "
    "WHERE (table_name, column_name) IN (('bookings', 'attachment_size'), "
    "('bookings', 'attachment_user_id'), ('journal_photos', 'size')) ORDER BY 1"
)


def test_upload_sizes_migration_adds_and_removes_the_columns(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0054")
    assert asyncio.run(_run(url, _COLUMNS)) == []
    command.upgrade(config, "0055")
    assert asyncio.run(_run(url, _COLUMNS)) == [
        "bookings.attachment_size",
        "bookings.attachment_user_id",
        "journal_photos.size",
    ]
    command.downgrade(config, "0054")
    assert asyncio.run(_run(url, _COLUMNS)) == []
