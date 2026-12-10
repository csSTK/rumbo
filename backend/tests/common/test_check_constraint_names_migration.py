import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy import CheckConstraint
from sqlalchemy.engine import make_url

import rumbo.main  # noqa: F401  (imports every model)
from rumbo.common.db import Base
from tests.helpers.migrations import BACKEND_DIR, _run

CHECKS = (
    "SELECT conname FROM pg_constraint WHERE contype = 'c' AND conname LIKE 'ck\\_%' "
    "ORDER BY conname"
)


def _config(database_url: str) -> tuple[Config, str]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config, url


def _doubled(names: list[str]) -> list[str]:
    return [n for n in names if "_ck_" in n]


def test_no_check_constraint_keeps_a_doubled_prefix_and_round_trips(database_url: str) -> None:
    config, url = _config(database_url)

    # 0061 is the renaming migration; later migrations add constraints, so compare at 0061.
    command.upgrade(config, "0061")
    after = asyncio.run(_run(url, CHECKS))
    assert after
    assert _doubled(after) == []

    command.downgrade(config, "0060")
    before = asyncio.run(_run(url, CHECKS))
    assert len(_doubled(before)) == 57
    assert len(before) == len(after)

    command.upgrade(config, "0061")
    assert asyncio.run(_run(url, CHECKS)) == after

    command.upgrade(config, "head")
    assert _doubled(asyncio.run(_run(url, CHECKS))) == []


def test_model_check_constraint_names_match_the_database(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "head")
    db_names = set(asyncio.run(_run(url, CHECKS)))
    model_names = {
        c.name
        for table in Base.metadata.tables.values()
        for c in table.constraints
        if isinstance(c, CheckConstraint) and c.name
    }
    assert model_names <= db_names
