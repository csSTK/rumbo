import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run, _tables
from tests.trips.test_migration import BACKEND_DIR


def _booking_fks(url: str) -> set[str]:
    sql = (
        "SELECT constraint_name FROM information_schema.table_constraints "
        "WHERE table_name = 'bookings' AND constraint_type = 'FOREIGN KEY'"
    )
    return set(asyncio.run(_run(url, sql)))


def _message_id_state(url: str) -> tuple[bool, bool]:
    col = asyncio.run(
        _run(
            url,
            "SELECT 1 FROM information_schema.columns "
            "WHERE table_name = 'inbound_emails' AND column_name = 'message_id'",
        )
    )
    uq = asyncio.run(
        _run(
            url,
            "SELECT 1 FROM information_schema.table_constraints WHERE table_name = "
            "'inbound_emails' AND constraint_name = 'uq_inbound_emails_user_message_id'",
        )
    )
    return bool(col), bool(uq)


def test_message_id_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert _message_id_state(url) == (True, True)
    command.downgrade(config, "0016")
    assert _message_id_state(url) == (False, False)
    assert "inbound_emails" in _tables(url)
    command.upgrade(config, "head")
    assert _message_id_state(url) == (True, True)


def test_inbound_emails_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "inbound_emails" in _tables(url)
    assert "fk_bookings_inbound_email_id_inbound_emails" in _booking_fks(url)

    command.downgrade(config, "0015")
    assert "inbound_emails" not in _tables(url)
    assert "bookings" in _tables(url)
    assert "fk_bookings_inbound_email_id_inbound_emails" not in _booking_fks(url)

    command.upgrade(config, "head")
    assert "inbound_emails" in _tables(url)
    assert "fk_bookings_inbound_email_id_inbound_emails" in _booking_fks(url)


def _extraction_state(url: str) -> dict[str, tuple[str, str | None]]:
    rows = asyncio.run(
        _run(
            url,
            "SELECT column_name || ':' || is_nullable || ':' || coalesce(column_default, '') "
            "FROM information_schema.columns WHERE table_name = 'inbound_emails' "
            "AND column_name IN ('extraction_attempts', 'next_attempt_at')",
        )
    )
    out: dict[str, tuple[str, str | None]] = {}
    for row in rows:
        name, nullable, default = str(row).split(":", 2)
        out[name] = (nullable, default or None)
    return out


def test_extraction_state_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    state = _extraction_state(url)
    assert state["extraction_attempts"] == ("NO", "0")
    assert state["next_attempt_at"][0] == "YES"
    command.downgrade(config, "0017")
    assert _extraction_state(url) == {}
    assert "inbound_emails" in _tables(url)
    command.upgrade(config, "head")
    assert set(_extraction_state(url)) == {"extraction_attempts", "next_attempt_at"}


def _raw_key_nullable(url: str) -> bool:
    rows = asyncio.run(
        _run(
            url,
            "SELECT is_nullable FROM information_schema.columns "
            "WHERE table_name = 'inbound_emails' AND column_name = 'raw_object_key'",
        )
    )
    return str(rows[0]) == "YES"


def test_raw_key_nullable_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert _raw_key_nullable(url) is True
    command.downgrade(config, "0018")
    assert _raw_key_nullable(url) is False
    command.upgrade(config, "head")
    assert _raw_key_nullable(url) is True


def _content_hash_state(url: str) -> tuple[bool, list[str]]:
    col = asyncio.run(
        _run(
            url,
            "SELECT 1 FROM information_schema.columns "
            "WHERE table_name = 'inbound_emails' AND column_name = 'content_hash'",
        )
    )
    cols = asyncio.run(
        _run(
            url,
            "SELECT a.attname FROM pg_constraint c JOIN pg_attribute a "
            "ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) "
            "WHERE c.conname = 'uq_inbound_emails_user_message_id' ORDER BY a.attname",
        )
    )
    return bool(col), [str(c) for c in cols]


def test_content_hash_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert _content_hash_state(url) == (True, ["content_hash", "message_id", "user_id"])
    uid = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', 'm@example.com', 'tok')",  # noqa: S608
        )
    )
    for h in ("h1", "h2"):
        asyncio.run(
            _run(
                url,
                "INSERT INTO inbound_emails (id, user_id, message_id, content_hash, received_at, "  # noqa: S608
                f"raw_object_key) VALUES ('{uuid.uuid4()}', '{uid}', '<dup@x>', '{h}', now(), 'k')",
            )
        )
    command.downgrade(config, "0020")
    assert _content_hash_state(url) == (False, ["message_id", "user_id"])
    kept = asyncio.run(_run(url, "SELECT message_id FROM inbound_emails"))
    assert len(kept) == 2 and len(set(kept)) == 2 and "<dup@x>" in kept
    command.upgrade(config, "head")
    assert _content_hash_state(url) == (True, ["content_hash", "message_id", "user_id"])
