# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def _sql(url: str, sql: str) -> list[str]:
    return asyncio.run(_run(url, sql))


def test_participants_migration_backfills_and_a_trigger_keeps_leavers(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0086")
    owner, member, trip = (str(uuid.uuid4()) for _ in range(3))
    for uid, email in ((owner, "o@example.com"), (member, "m@example.com")):
        _sql(
            url, f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', '{email}', '{uid}')"
        )
    _sql(url, f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')")
    _sql(
        url,
        f"INSERT INTO trip_members (trip_id, user_id, role) VALUES ('{trip}', '{owner}', 'owner')",
    )

    command.upgrade(config, "0087")
    count = f"SELECT count(*) FROM trip_participants WHERE trip_id = '{trip}'"
    assert _sql(url, count) == ["1"]  # backfilled from the existing member
    _sql(
        url,
        f"INSERT INTO trip_members (trip_id, user_id, role) VALUES "
        f"('{trip}', '{member}', 'editor')",
    )
    assert _sql(url, count) == ["2"]  # the trigger adds later members
    # A member row may go while the participant row stays.
    _sql(url, f"DELETE FROM trip_members WHERE trip_id = '{trip}' AND user_id = '{member}'")
    assert _sql(url, count) == ["2"]
    # Rejoining reuses the participant row.
    _sql(
        url,
        f"INSERT INTO trip_members (trip_id, user_id, role) VALUES "
        f"('{trip}', '{member}', 'viewer')",
    )
    assert _sql(url, count) == ["2"]

    command.downgrade(config, "0086")
    assert _sql(
        url, "SELECT count(*) FROM pg_trigger WHERE tgname = 'trip_members_add_participant'"
    ) == ["0"]
    command.upgrade(config, "head")
