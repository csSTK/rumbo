import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def _config(database_url: str) -> tuple[Config, str]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config, url


def _sql(url: str, sql: str) -> list[str]:
    return asyncio.run(_run(url, sql))


def _rejected(url: str, sql: str) -> bool:
    try:
        _sql(url, sql)
    except Exception:
        return True
    return False


def _insert_booking(trip: uuid.UUID, source: str) -> str:
    return (
        "INSERT INTO bookings (id, trip_id, type, source) "  # noqa: S608
        f"VALUES ('{uuid.uuid4()}', '{trip}', 'other', '{source}')"
    )


def test_existing_inbound_rows_become_email_and_checks_hold(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "0058")
    uid, trip, row = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    _sql(url, f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', 'm@example.com', 't')")  # noqa: S608
    _sql(url, f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')")  # noqa: S608
    _sql(
        url,
        "INSERT INTO inbound_emails (id, user_id, received_at) "  # noqa: S608
        f"VALUES ('{row}', '{uid}', now())",
    )
    assert _rejected(url, _insert_booking(trip, "file"))

    command.upgrade(config, "0059")
    assert _sql(url, f"SELECT kind FROM inbound_emails WHERE id = '{row}'") == ["email"]  # noqa: S608
    assert _rejected(
        url,
        "INSERT INTO inbound_emails (id, user_id, received_at, kind) "  # noqa: S608
        f"VALUES ('{uuid.uuid4()}', '{uid}', now(), 'other')",
    )
    _sql(
        url,
        "INSERT INTO inbound_emails (id, user_id, received_at, kind, file_name, "  # noqa: S608
        "file_content_type, file_size) "
        f"VALUES ('{uuid.uuid4()}', '{uid}', now(), 'file', 'a.pdf', 'application/pdf', 123)",
    )
    _sql(url, _insert_booking(trip, "file"))
    assert _rejected(url, _insert_booking(trip, "foo"))


def test_downgrade_refuses_while_file_bookings_exist_then_succeeds(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "0059")
    trip = uuid.uuid4()
    _sql(url, f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')")  # noqa: S608
    _sql(url, _insert_booking(trip, "file"))
    with pytest.raises(RuntimeError, match="Cannot downgrade 0059"):
        command.downgrade(config, "0058")
    assert _sql(url, "SELECT count(*) FROM bookings WHERE source = 'file'") == ["1"]

    _sql(url, "DELETE FROM bookings")
    command.downgrade(config, "0058")
    assert _rejected(url, _insert_booking(trip, "file"))
    cols = _sql(
        url,
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_name = 'inbound_emails' AND column_name IN ('kind', 'file_name')",
    )
    assert cols == []
    command.upgrade(config, "head")
