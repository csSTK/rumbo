import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

AUTH_TABLES = {"users", "magic_link_tokens", "sessions"}


def test_auth_migration_upgrades_and_downgrades(database_url: str) -> None:
    # Throwaway database in the test container so the shared schema stays untouched.
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert AUTH_TABLES <= _tables(url)

    command.downgrade(config, "base")
    assert not (AUTH_TABLES & _tables(url))

    command.upgrade(config, "head")
    assert AUTH_TABLES <= _tables(url)


def test_login_code_migration_keeps_existing_tokens_and_round_trips(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    columns_sql = (
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_name = 'magic_link_tokens' AND column_name IN "
        "('nonce_hash', 'device_hint', 'code_hash', 'code_expires_at', 'code_attempts')"
    )

    command.upgrade(config, "0063")
    assert not asyncio.run(_run(url, columns_sql))
    asyncio.run(
        _run(
            url,
            "INSERT INTO magic_link_tokens (id, email, token_hash, expires_at) "
            "VALUES (gen_random_uuid(), 'old@example.com', 'h1', now() + interval '1 hour')",
        )
    )

    command.upgrade(config, "head")
    assert len(asyncio.run(_run(url, columns_sql))) == 5
    rows = asyncio.run(
        _run(
            url,
            "SELECT concat_ws('|', nonce_hash IS NULL, code_attempts) "
            "FROM magic_link_tokens WHERE token_hash = 'h1'",
        )
    )
    assert rows == ["t|0"]
    indexes = asyncio.run(
        _run(url, "SELECT indexname FROM pg_indexes WHERE tablename = 'magic_link_tokens'")
    )
    assert any("nonce_hash" in i for i in indexes)

    command.downgrade(config, "0063")
    assert not asyncio.run(_run(url, columns_sql))
    command.upgrade(config, "head")
    assert len(asyncio.run(_run(url, columns_sql))) == 5


def test_locale_auto_migration_keeps_existing_users_off_and_defaults_new_on(
    database_url: str,
) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    col_sql = (
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_name = 'users' AND column_name = 'locale_auto'"
    )

    command.upgrade(config, "0072")
    assert not asyncio.run(_run(url, col_sql))
    asyncio.run(
        _run(
            url,
            "INSERT INTO users (id, email, inbox_token) "
            "VALUES (gen_random_uuid(), 'old@example.com', 'tok-old')",
        )
    )

    command.upgrade(config, "0073")
    asyncio.run(
        _run(
            url,
            "INSERT INTO users (id, email, inbox_token) "
            "VALUES (gen_random_uuid(), 'new@example.com', 'tok-new')",
        )
    )
    rows = asyncio.run(_run(url, "SELECT locale_auto FROM users ORDER BY email"))
    assert rows == ["True", "False"]

    command.downgrade(config, "0072")
    assert not asyncio.run(_run(url, col_sql))
    command.upgrade(config, "head")
    assert asyncio.run(_run(url, col_sql))
