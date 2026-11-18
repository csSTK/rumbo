import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables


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
