import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from tests.helpers.migrations import BACKEND_DIR, TRIP_TABLES, _run, _tables

CHECKLIST_TABLES = {"checklist_items"}


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _scratch_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def test_checklist_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "head")
    assert CHECKLIST_TABLES <= _tables(url)

    command.downgrade(config, "0029")
    assert not (CHECKLIST_TABLES & _tables(url))
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert CHECKLIST_TABLES <= _tables(url)


def test_checklist_position_index_is_partial_on_live_rows(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    async def index_def() -> str:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                row = await conn.execute(
                    text(
                        "SELECT indexdef FROM pg_indexes "
                        "WHERE tablename = 'checklist_items' "
                        "AND indexname = 'uq_checklist_items_trip_id_position'"
                    )
                )
                return str(row.scalar_one())
        finally:
            await engine.dispose()

    definition = asyncio.run(index_def())
    assert "UNIQUE" in definition
    assert "trip_id" in definition and "position" in definition
    assert "deleted_at IS NULL" in definition


def test_checklist_check_constraints_are_named(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    async def constraint_names() -> set[str]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                rows = await conn.execute(
                    text(
                        "SELECT conname FROM pg_constraint "
                        "WHERE conrelid = 'checklist_items'::regclass AND contype = 'c'"
                    )
                )
                return {str(r[0]) for r in rows}
        finally:
            await engine.dispose()

    names = asyncio.run(constraint_names())
    assert "ck_checklist_items_checked_by_needs_checked_at" in names
    assert "ck_checklist_items_checked_together" not in names


def test_checklist_quantity_migration_adds_and_drops_column(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    async def columns() -> set[str]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                rows = await conn.execute(
                    text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name = 'checklist_items'"
                    )
                )
                return {str(r[0]) for r in rows}
        finally:
            await engine.dispose()

    command.upgrade(config, "head")
    assert "quantity" in asyncio.run(columns())
    command.downgrade(config, "0034")
    assert "quantity" not in asyncio.run(columns())
    command.upgrade(config, "head")
    assert "quantity" in asyncio.run(columns())


def test_checklist_private_migration_adds_and_drops_column(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    async def state() -> tuple[set[str], set[str], set[str]]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                cols = await conn.execute(
                    text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name = 'checklist_items'"
                    )
                )
                cons = await conn.execute(
                    text(
                        "SELECT conname FROM pg_constraint "
                        "WHERE conrelid = 'checklist_items'::regclass"
                    )
                )
                idx = await conn.execute(
                    text("SELECT indexname FROM pg_indexes WHERE tablename = 'checklist_items'")
                )
                return (
                    {str(r[0]) for r in cols},
                    {str(r[0]) for r in cons},
                    {str(r[0]) for r in idx},
                )
        finally:
            await engine.dispose()

    command.upgrade(config, "head")
    cols, cons, idx = asyncio.run(state())
    assert "private_user_id" in cols
    assert "ck_checklist_items_private_is_assigned" in cons
    assert "fk_checklist_items_trip_id_private_user_id_trip_members" in cons
    assert "ix_checklist_items_trip_id_private_user_id" in idx

    command.downgrade(config, "0046")
    cols, cons, idx = asyncio.run(state())
    assert "private_user_id" not in cols
    assert "ck_checklist_items_private_is_assigned" not in cons
    assert "ix_checklist_items_trip_id_private_user_id" not in idx

    command.upgrade(config, "head")
    assert "private_user_id" in asyncio.run(state())[0]
