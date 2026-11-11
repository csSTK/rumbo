import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run
from tests.trips.test_migration import BACKEND_DIR


def _position_state(url: str) -> tuple[bool, bool]:
    col = asyncio.run(
        _run(
            url,
            "SELECT is_nullable FROM information_schema.columns "
            "WHERE table_name = 'poll_options' AND column_name = 'position'",
        )
    )
    return bool(col), col == ["NO"]


def test_position_migration_backfills_existing_options(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0021")
    assert _position_state(url) == (False, False)
    uid, tid, poll_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    places = [uuid.uuid4() for _ in range(3)]
    # Throwaway database, fixed UUID literals only.
    statements = [
        f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', 'p@example.com', 'tok')",  # noqa: S608
        f"INSERT INTO trips (id, title, travel_style) VALUES ('{tid}', 'T', 'road_trip')",  # noqa: S608
        f"INSERT INTO polls (id, trip_id, question) VALUES ('{poll_id}', '{tid}', 'Q')",  # noqa: S608
    ]
    for i, pid in enumerate(places):
        statements.append(
            "INSERT INTO places (id, name, location, country_code, timezone) VALUES "  # noqa: S608
            f"('{pid}', 'P{i}', ST_GeogFromText('SRID=4326;POINT(-9 38)'), 'PT', 'Europe/Lisbon')"  # noqa: S608
        )
    # created_at ascends in insertion order, so the backfill must rank the options that way.
    for i, pid in enumerate(places):
        statements.append(
            "INSERT INTO poll_options (id, poll_id, place_id, created_at, updated_at) VALUES "  # noqa: S608
            f"('{uuid.uuid4()}', '{poll_id}', '{pid}', "  # noqa: S608
            f"now() - interval '{3 - i} minutes', now())"  # noqa: S608
        )
    for sql in statements:
        asyncio.run(_run(url, sql))

    command.upgrade(config, "head")
    assert _position_state(url) == (True, True)
    rows = asyncio.run(
        _run(
            url,
            "SELECT position FROM poll_options WHERE poll_id = "  # noqa: S608
            f"'{poll_id}' ORDER BY created_at",  # noqa: S608
        )
    )
    assert rows == ["0", "1", "2"]
