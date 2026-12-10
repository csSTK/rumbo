"""Schema drift: `alembic upgrade head` on a fresh database must match `Base.metadata`."""

import asyncio
import importlib
import pkgutil
import uuid

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from sqlalchemy import CheckConstraint
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

import rumbo
from tests.helpers.migrations import BACKEND_DIR, _run

# Tables and indexes that exist only in the database (PostGIS, helper tables), not in the models.
IGNORED_TABLES = {"spatial_ref_sys"}


def _import_all_models() -> None:
    for module in pkgutil.walk_packages(rumbo.__path__, "rumbo."):
        if module.name.endswith(".models"):
            importlib.import_module(module.name)


def _include_object(obj: object, name: str | None, type_: str, *args: object) -> bool:
    return not (type_ == "table" and name in IGNORED_TABLES)


# Geography columns use custom types that reflection cannot map, so only their presence is compared.
# The FK cycle (bookings, days, lodgings, stops) is a known model shape, not drift.
@pytest.mark.filterwarnings("ignore:Did not recognize type .geography.")
@pytest.mark.filterwarnings("ignore:Cannot correctly sort tables")
def test_head_schema_matches_models(database_url: str) -> None:
    from rumbo.common.db import Base

    _import_all_models()
    name = f"drift_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)

    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    async def drift() -> list[object]:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as conn:

                def compare(sync_conn: object) -> list[object]:
                    context = MigrationContext.configure(
                        sync_conn,  # type: ignore[arg-type]
                        opts={"compare_type": True, "include_object": _include_object},
                    )
                    return list(compare_metadata(context, Base.metadata))

                return await conn.run_sync(compare)  # type: ignore[arg-type]
        finally:
            await engine.dispose()

    try:
        command.upgrade(config, "head")
        diffs = asyncio.run(drift())
        db_checks = set(
            asyncio.run(
                _run(
                    url,
                    "SELECT conrelid::regclass::text || '.' || conname::text FROM pg_constraint "
                    "WHERE contype = 'c' AND connamespace = 'public'::regnamespace "
                    "AND conrelid::regclass::text <> 'spatial_ref_sys'",
                )
            )
        )
    finally:
        asyncio.run(_run(database_url, f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
    assert diffs == [], "migrations drift from the models:\n" + "\n".join(map(str, diffs))
    # compare_metadata does not look at CHECK constraints, so compare their names directly.
    model_checks = {
        f"{table.name}.{c.name}"
        for table in Base.metadata.tables.values()
        for c in table.constraints
        if isinstance(c, CheckConstraint) and c.name and table.name not in IGNORED_TABLES
    }
    assert db_checks - model_checks == set(), "CHECK constraints only in the database"
    assert model_checks - db_checks == set(), "CHECK constraints only in the models"
