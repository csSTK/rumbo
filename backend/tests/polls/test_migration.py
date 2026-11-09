import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run, _tables
from tests.trips.test_migration import BACKEND_DIR

POLL_CONSTRAINTS = {
    "uq_poll_options_id_poll_id",
    "uq_poll_votes_poll_id_user_id",
    "fk_poll_votes_option_in_poll",
    "ck_polls_status",
}


def _constraints(url: str) -> set[str]:
    return set(asyncio.run(_run(url, "SELECT conname FROM pg_constraint")))


def test_polls_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert {"polls", "poll_options", "poll_votes"} <= _tables(url)
    found = _constraints(url)
    assert POLL_CONSTRAINTS <= found, sorted(found)
    command.downgrade(config, "0010")
    assert {"polls", "poll_options", "poll_votes"}.isdisjoint(_tables(url))
    assert "documents" in _tables(url)
    command.upgrade(config, "head")
    assert {"polls", "poll_options", "poll_votes"} <= _tables(url)
