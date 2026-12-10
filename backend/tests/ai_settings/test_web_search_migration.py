# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run

COLUMNS_SQL = (
    "SELECT table_name || '.' || column_name FROM information_schema.columns "
    "WHERE (table_name = 'user_ai_settings' AND column_name = 'web_search_enabled') "
    "OR (table_name = 'ai_usage' AND column_name = 'web_searches')"
)


def test_web_search_migration_keeps_existing_rows_and_round_trips(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    user_id = str(uuid.uuid4())

    command.upgrade(config, "0064")
    assert not asyncio.run(_run(url, COLUMNS_SQL))
    for statement in (
        "INSERT INTO users (id, email, inbox_token) "
        f"VALUES ('{user_id}', 'old@example.com', '{user_id}')",
        f"INSERT INTO user_ai_settings (user_id) VALUES ('{user_id}')",
        f"INSERT INTO ai_usage (id, user_id, feature, provider, model) "
        f"VALUES (gen_random_uuid(), '{user_id}', 'chat', 'anthropic', 'm')",
    ):
        asyncio.run(_run(url, statement))

    command.upgrade(config, "head")
    assert sorted(asyncio.run(_run(url, COLUMNS_SQL))) == [
        "ai_usage.web_searches",
        "user_ai_settings.web_search_enabled",
    ]
    settings = asyncio.run(
        _run(url, f"SELECT web_search_enabled FROM user_ai_settings WHERE user_id = '{user_id}'")
    )
    usage = asyncio.run(_run(url, "SELECT web_searches FROM ai_usage"))
    assert settings == ["False"]
    assert usage == ["0"]

    command.downgrade(config, "0064")
    assert not asyncio.run(_run(url, COLUMNS_SQL))
    assert asyncio.run(_run(url, "SELECT count(*) FROM ai_usage")) == ["1"]

    command.upgrade(config, "head")
    assert len(asyncio.run(_run(url, COLUMNS_SQL))) == 2
