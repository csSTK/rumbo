# ruff: noqa: S608
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

VISITED_CACHE = "visited_cache"


def _columns(url: str, table: str) -> set[str]:
    sql = (
        "SELECT column_name FROM information_schema.columns "
        f"WHERE table_schema = 'public' AND table_name = '{table}'"
    )
    return set(asyncio.run(_run(url, sql)))


def test_visited_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0070")
    assert VISITED_CACHE not in _tables(url)
    assert "count_in_visited" not in _columns(url, "trip_members")

    user = uuid.uuid4()
    trip = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO users (id, email, inbox_token) VALUES ('{user}', 'a@example.com', 'tok')",
        )
    )
    asyncio.run(
        _run(
            url,
            f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'Trip', 'road_trip')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO trip_members (trip_id, user_id, role) "
            f"VALUES ('{trip}', '{user}', 'owner')",
        )
    )

    command.upgrade(config, "head")
    assert VISITED_CACHE in _tables(url)
    assert {"user_id", "fingerprint", "payload", "computed_at"} <= _columns(url, VISITED_CACHE)
    assert "count_in_visited" in _columns(url, "trip_members")
    flags = asyncio.run(_run(url, "SELECT count_in_visited FROM trip_members"))
    assert flags == ["True"]

    command.downgrade(config, "0070")
    assert VISITED_CACHE not in _tables(url)
    assert "count_in_visited" not in _columns(url, "trip_members")
    assert asyncio.run(_run(url, "SELECT role FROM trip_members")) == ["owner"]

    command.upgrade(config, "head")
    assert VISITED_CACHE in _tables(url)
    assert "count_in_visited" in _columns(url, "trip_members")


def test_visited_cache_rows_are_removed_with_their_user(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    user = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO users (id, email, inbox_token) VALUES ('{user}', 'b@example.com', 'tok')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO visited_cache (user_id, fingerprint, payload, computed_at) "
            f"VALUES ('{user}', 'fp', '{{}}', now())",
        )
    )
    asyncio.run(_run(url, f"DELETE FROM users WHERE id = '{user}'"))
    assert asyncio.run(_run(url, "SELECT count(*) FROM visited_cache")) == ["0"]
