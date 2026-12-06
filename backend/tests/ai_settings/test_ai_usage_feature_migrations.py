"""ai_usage.feature CHECK: migrations 0008 (adds 'reflow') and 0009 (adds 'hints'), up and down.

Targets are pinned by revision id. The check constraint is `ck_ai_usage_feature`; a downgrade
deletes the rows of the feature it adds and puts back the previous list.
"""

import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError

from rumbo.ai_settings.models import FEATURES
from tests.helpers.migrations import BACKEND_DIR, _run

# Revision ids: 0007 is planner_runs (the ai_usage check is still the 0004 list there).
BEFORE_0008 = "0007"
AFTER_0008 = "0008"
AFTER_0009 = "0009"


def test_hints_is_a_known_feature() -> None:
    assert "hints" in FEATURES


def _new_db_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _insert_user(url: str, user: uuid.UUID) -> None:
    # Fixed UUID literal in a throwaway database.
    sql = (
        "INSERT INTO users (id, email, inbox_token) VALUES "  # noqa: S608
        f"('{user}', '{user}@example.test', '{uuid.uuid4().hex}')"
    )
    asyncio.run(_run(url, sql))


def _insert_usage(url: str, user: uuid.UUID, feature: str) -> None:
    sql = (
        "INSERT INTO ai_usage (id, user_id, feature, provider, model) VALUES "  # noqa: S608
        f"('{uuid.uuid4()}', '{user}', '{feature}', 'anthropic', 'm')"
    )
    asyncio.run(_run(url, sql))


def _usage_count(url: str, feature: str) -> int:
    sql = f"SELECT count(*) FROM ai_usage WHERE feature = '{feature}'"  # noqa: S608
    return int(asyncio.run(_run(url, sql))[0])


def _assert_rejected(url: str, user: uuid.UUID, feature: str) -> None:
    with pytest.raises(IntegrityError):
        _insert_usage(url, user, feature)


def test_0008_accepts_reflow_and_rejects_hints(database_url: str) -> None:
    url = _new_db_url(database_url)
    user = uuid.uuid4()
    command.upgrade(_config(url), AFTER_0008)
    _insert_user(url, user)

    _insert_usage(url, user, "reflow")
    assert _usage_count(url, "reflow") == 1
    _assert_rejected(url, user, "hints")


def test_0008_downgrade_deletes_reflow_rows_and_restores_constraint(database_url: str) -> None:
    url = _new_db_url(database_url)
    user = uuid.uuid4()
    config = _config(url)
    command.upgrade(config, AFTER_0008)
    _insert_user(url, user)
    _insert_usage(url, user, "reflow")
    _insert_usage(url, user, "chat")

    command.downgrade(config, BEFORE_0008)

    assert _usage_count(url, "reflow") == 0
    assert _usage_count(url, "chat") == 1
    _assert_rejected(url, user, "reflow")


def test_0009_upgrade_accepts_hints_and_keeps_existing_rows(database_url: str) -> None:
    url = _new_db_url(database_url)
    user = uuid.uuid4()
    config = _config(url)
    command.upgrade(config, AFTER_0008)
    _insert_user(url, user)
    _insert_usage(url, user, "chat")
    _insert_usage(url, user, "reflow")

    command.upgrade(config, AFTER_0009)

    _insert_usage(url, user, "hints")
    assert _usage_count(url, "hints") == 1
    assert _usage_count(url, "chat") == 1
    assert _usage_count(url, "reflow") == 1


def test_0009_downgrade_deletes_hints_rows_and_restores_constraint(database_url: str) -> None:
    url = _new_db_url(database_url)
    user = uuid.uuid4()
    config = _config(url)
    command.upgrade(config, AFTER_0009)
    _insert_user(url, user)
    _insert_usage(url, user, "hints")
    _insert_usage(url, user, "reflow")
    _insert_usage(url, user, "chat")

    command.downgrade(config, AFTER_0008)

    assert _usage_count(url, "hints") == 0
    assert _usage_count(url, "reflow") == 1
    assert _usage_count(url, "chat") == 1
    _assert_rejected(url, user, "hints")
    _insert_usage(url, user, "reflow")
