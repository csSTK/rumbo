# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

CHAT_TABLES = {"chat_sessions", "chat_messages"}


def test_chat_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert CHAT_TABLES <= _tables(url)

    command.downgrade(config, "0005")
    assert not (CHAT_TABLES & _tables(url))
    assert "trips" in _tables(url)

    command.upgrade(config, "head")
    assert CHAT_TABLES <= _tables(url)


def _proposal_applied_column(url: str) -> list[str]:
    sql = (
        "SELECT data_type || '|' || is_nullable FROM information_schema.columns "
        "WHERE table_schema = 'public' AND table_name = 'chat_messages' "
        "AND column_name = 'proposal_applied'"
    )
    return asyncio.run(_run(url, sql))


def _new_database(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def test_proposal_applied_upgrades_and_downgrades(database_url: str) -> None:
    url = _new_database(database_url)
    config = _config(url)

    command.upgrade(config, "head")
    assert _proposal_applied_column(url) == ["jsonb|YES"]

    command.downgrade(config, "0058")
    assert _proposal_applied_column(url) == []
    assert CHAT_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert _proposal_applied_column(url) == ["jsonb|YES"]


def test_existing_chat_messages_get_null_proposal_applied(database_url: str) -> None:
    url = _new_database(database_url)
    config = _config(url)
    command.upgrade(config, "0058")

    user_id, trip_id, session_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    asyncio.run(
        _run(
            url,
            "INSERT INTO users (id, email, inbox_token, created_at, updated_at) "
            f"VALUES ('{user_id}', 'mig@example.test', 'tok_{user_id.hex}', now(), now())",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO trips (id, title, travel_style, created_at, updated_at) "
            f"VALUES ('{trip_id}', 'Mig', 'road_trip', now(), now())",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO chat_sessions "
            "(id, user_id, trip_id, last_message_at, created_at, updated_at) "
            f"VALUES ('{session_id}', '{user_id}', '{trip_id}', now(), now(), now())",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO chat_messages (id, session_id, position, role, content, created_at) "
            f"VALUES ('{uuid.uuid4()}', '{session_id}', 0, 'user', '[]'::jsonb, now())",
        )
    )

    command.upgrade(config, "head")
    nulls = asyncio.run(
        _run(url, "SELECT count(*) FROM chat_messages WHERE proposal_applied IS NULL")
    )
    assert nulls == ["1"]
