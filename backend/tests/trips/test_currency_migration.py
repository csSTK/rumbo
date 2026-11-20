# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def test_currency_migration_backfills_from_budget_currency_else_owner_home(
    database_url: str,
) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    col = (
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'trips' AND column_name = 'currency'"
    )
    command.upgrade(config, "0044")
    assert asyncio.run(_run(url, col)) == ["0"]

    owner, with_budget, home_only, no_owner = (str(uuid.uuid4()) for _ in range(4))
    asyncio.run(
        _run(
            url,
            "INSERT INTO users (id, email, inbox_token, home_currency) "
            f"VALUES ('{owner}', 'o@example.com', 'tok', 'GBP')",
        )
    )
    for tid, budget in ((with_budget, "'USD'"), (home_only, "NULL"), (no_owner, "NULL")):
        asyncio.run(
            _run(
                url,
                "INSERT INTO trips (id, title, travel_style, daily_budget_currency) "
                f"VALUES ('{tid}', 'T', 'road_trip', {budget})",
            )
        )
    for tid in (with_budget, home_only):
        asyncio.run(
            _run(
                url,
                "INSERT INTO trip_members (trip_id, user_id, role) "
                f"VALUES ('{tid}', '{owner}', 'owner')",
            )
        )

    command.upgrade(config, "0045")
    assert asyncio.run(_run(url, col)) == ["1"]
    got = asyncio.run(
        _run(
            url,
            f"SELECT id || ':' || currency FROM trips WHERE id IN "
            f"('{with_budget}', '{home_only}', '{no_owner}')",
        )
    )
    assert sorted(got) == sorted([f"{with_budget}:USD", f"{home_only}:GBP", f"{no_owner}:EUR"])

    command.downgrade(config, "0044")
    assert asyncio.run(_run(url, col)) == ["0"]
