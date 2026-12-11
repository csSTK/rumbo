import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError

from rumbo.ai_settings.models import FEATURES
from rumbo.planner.models import RUN_KINDS
from tests.helpers.migrations import BACKEND_DIR, _run, _tables

# 0073 adds 'import' to planner_runs.kind and ai_usage.feature; 0072 is the revision before it.
BEFORE_0073 = "0072"
AFTER_0073 = "0073"


def _planner_runs_columns(url: str) -> set[str]:
    sql = "SELECT column_name FROM information_schema.columns WHERE table_name = 'planner_runs'"
    return set(asyncio.run(_run(url, sql)))


def test_planner_runs_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "planner_runs" in _tables(url)
    command.downgrade(config, "0006")
    assert "planner_runs" not in _tables(url)
    assert "chat_sessions" in _tables(url)
    command.upgrade(config, "head")
    assert "planner_runs" in _tables(url)


def test_planner_runs_error_code_column_is_added_and_dropped(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "error_code" in _planner_runs_columns(url)
    command.downgrade(config, "0024")
    assert "error_code" not in _planner_runs_columns(url)


def test_planner_runs_day_id_column_is_added_and_dropped(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "day_id" in _planner_runs_columns(url)
    command.downgrade(config, "0037")
    assert "day_id" not in _planner_runs_columns(url)
    command.upgrade(config, "head")
    assert "day_id" in _planner_runs_columns(url)


def test_planner_runs_day_id_backfills_reflow_runs_from_the_proposal(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0037")
    tid, day, linked, orphan, junk = (uuid.uuid4() for _ in range(5))
    gone = uuid.uuid4()

    def run_sql(trip: uuid.UUID, run: uuid.UUID, day_ref: str) -> str:
        return (
            "INSERT INTO planner_runs (id, trip_id, kind, status, prompt, proposal, "  # noqa: S608
            "applied_days, created_at, updated_at) VALUES "
            f"('{run}', '{trip}', 'reflow', 'proposed', 'p', "
            f"'{{\"day_id\": \"{day_ref}\"}}', '[]', now(), now())"
        )

    # Throwaway database, fixed UUID literals only.
    statements = [
        f"INSERT INTO trips (id, title, travel_style) VALUES ('{tid}', 'T', 'road_trip')",  # noqa: S608
        f"INSERT INTO days (id, trip_id, position) VALUES ('{day}', '{tid}', 0)",  # noqa: S608
        run_sql(tid, linked, str(day)),
        run_sql(tid, orphan, str(gone)),
        run_sql(tid, junk, "nope"),
    ]
    for sql in statements:
        asyncio.run(_run(url, sql))

    command.upgrade(config, "head")
    sql = "SELECT coalesce(day_id::text, 'null') FROM planner_runs WHERE id = '{}'"  # noqa: S608
    assert asyncio.run(_run(url, sql.format(linked))) == [str(day)]
    assert asyncio.run(_run(url, sql.format(orphan))) == ["null"]
    assert asyncio.run(_run(url, sql.format(junk))) == ["null"]


def test_import_is_a_known_run_kind_and_ai_feature() -> None:
    assert "import" in RUN_KINDS
    assert "import" in FEATURES


def test_alembic_has_a_single_head() -> None:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    assert ScriptDirectory.from_config(config).get_heads() == [AFTER_0073]


def _new_db_config(database_url: str) -> tuple[str, Config]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return url, config


def _insert_trip(url: str, trip: uuid.UUID) -> None:
    # Fixed UUID literal in a throwaway database.
    sql = f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')"  # noqa: S608
    asyncio.run(_run(url, sql))


def _insert_run(url: str, trip: uuid.UUID, kind: str) -> None:
    # Fixed UUID literal and kind names in a throwaway database.
    sql = (
        "INSERT INTO planner_runs (id, trip_id, kind, status, prompt, proposal, "  # noqa: S608
        "applied_days, created_at, updated_at) VALUES "
        f"('{uuid.uuid4()}', '{trip}', '{kind}', 'proposed', 'p', '{{}}', '[]', now(), now())"
    )
    asyncio.run(_run(url, sql))


def _run_count(url: str, kind: str) -> int:
    sql = f"SELECT count(*) FROM planner_runs WHERE kind = '{kind}'"  # noqa: S608
    return int(asyncio.run(_run(url, sql))[0])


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


def test_0073_accepts_import_runs_and_keeps_existing_rows(database_url: str) -> None:
    url, config = _new_db_config(database_url)
    trip = uuid.uuid4()
    command.upgrade(config, BEFORE_0073)
    _insert_trip(url, trip)
    _insert_run(url, trip, "reflow")

    command.upgrade(config, AFTER_0073)

    _insert_run(url, trip, "import")
    assert _run_count(url, "import") == 1
    assert _run_count(url, "reflow") == 1


def test_0073_accepts_import_usage_rows(database_url: str) -> None:
    url, config = _new_db_config(database_url)
    user = uuid.uuid4()
    command.upgrade(config, AFTER_0073)
    _insert_user(url, user)

    _insert_usage(url, user, "import")

    assert _usage_count(url, "import") == 1


def test_0073_downgrade_deletes_import_rows_and_refuses_new_ones(database_url: str) -> None:
    url, config = _new_db_config(database_url)
    trip = uuid.uuid4()
    user = uuid.uuid4()
    command.upgrade(config, AFTER_0073)
    _insert_trip(url, trip)
    _insert_user(url, user)
    _insert_run(url, trip, "import")
    _insert_run(url, trip, "reflow")
    _insert_usage(url, user, "import")
    _insert_usage(url, user, "chat")

    command.downgrade(config, BEFORE_0073)

    assert _run_count(url, "import") == 0
    assert _run_count(url, "reflow") == 1
    assert _usage_count(url, "import") == 0
    assert _usage_count(url, "chat") == 1
    with pytest.raises(IntegrityError):
        _insert_run(url, trip, "import")
    with pytest.raises(IntegrityError):
        _insert_usage(url, user, "import")
