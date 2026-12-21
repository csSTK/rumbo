import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables


def _names(url: str, sql: str) -> set[str]:
    return set(asyncio.run(_run(url, sql)))


def _constraints(url: str) -> set[str]:
    return _names(
        url,
        "SELECT constraint_name FROM information_schema.table_constraints "
        "WHERE table_name = 'transport_status'",
    )


def _indexes(url: str) -> set[str]:
    return _names(
        url,
        "SELECT indexname FROM pg_indexes WHERE tablename = 'transport_status'",
    )


def test_transport_status_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "transport_status" in _tables(url)
    assert _constraints(url) >= {
        "uq_transport_status_booking_id",
        "ck_transport_status_status",
        "ck_transport_status_provider",
        "fk_transport_status_booking_id_bookings",
        "fk_transport_status_trip_id_trips",
    }
    assert _indexes(url) >= {"ix_transport_status_trip_id"}
    assert "checked_at" in _names(
        url,
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'transport_status'",
    )

    command.downgrade(config, "0028")
    assert "transport_status" not in _tables(url)
    assert "bookings" in _tables(url)

    command.upgrade(config, "head")
    assert "transport_status" in _tables(url)
