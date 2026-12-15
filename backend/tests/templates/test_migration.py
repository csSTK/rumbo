import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, TRIP_TABLES, _run, _tables

TEMPLATE_TABLES = {"trip_templates"}


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _scratch_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def _rows(url: str, sql: str) -> set[str]:
    return set(asyncio.run(_run(url, sql)))


def test_trip_templates_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "0066")
    assert not (TEMPLATE_TABLES & _tables(url))

    command.upgrade(config, "head")
    assert TEMPLATE_TABLES <= _tables(url)

    command.downgrade(config, "0066")
    assert not (TEMPLATE_TABLES & _tables(url))
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert TEMPLATE_TABLES <= _tables(url)


def test_trip_templates_foreign_keys_and_checks(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    fks = _rows(
        url,
        "SELECT conname || '|' || confdeltype::text FROM pg_constraint "
        "WHERE conrelid = 'trip_templates'::regclass AND contype = 'f'",
    )
    assert fks == {
        "fk_trip_templates_owner_user_id_users|c",
        "fk_trip_templates_source_trip_id_trips|n",
    }
    checks = _rows(
        url,
        "SELECT conname FROM pg_constraint "
        "WHERE conrelid = 'trip_templates'::regclass AND contype = 'c'",
    )
    assert checks == {
        "ck_trip_templates_title_length",
        "ck_trip_templates_description_length",
        "ck_trip_templates_travel_style",
        "ck_trip_templates_day_count",
    }
    assert _rows(url, "SELECT indexname FROM pg_indexes WHERE tablename = 'trip_templates'") >= {
        "ix_trip_templates_owner_user_id"
    }


# Reflection warns about PostGIS columns of unrelated tables; trip_templates has none.
@pytest.mark.filterwarnings("ignore:Did not recognize type .geography.")
def test_trip_template_model_matches_migrated_schema(database_url: str) -> None:
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext
    from sqlalchemy import Column, MetaData, Table, Uuid
    from sqlalchemy.ext.asyncio import create_async_engine

    from rumbo.templates.models import TripTemplate

    metadata = MetaData()
    # Stubs so the foreign keys resolve; the filter below keeps them out of the comparison.
    for stub in ("users", "trips"):
        Table(stub, metadata, Column("id", Uuid(), primary_key=True))
    TripTemplate.__table__.to_metadata(metadata)

    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    def only_templates(
        obj: object, name: str | None, type_: str, reflected: bool, compare_to: object
    ) -> bool:
        if type_ == "table":
            return name in TEMPLATE_TABLES
        table = getattr(obj, "table", None)
        if table is None:
            table = getattr(compare_to, "table", None)
        return table is not None and table.name in TEMPLATE_TABLES

    async def drift() -> list[object]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:

                def compare(sync_conn: object) -> list[object]:
                    context = MigrationContext.configure(
                        sync_conn,  # type: ignore[arg-type]
                        opts={"compare_type": True, "include_object": only_templates},
                    )
                    return list(compare_metadata(context, metadata))

                return await conn.run_sync(compare)
        finally:
            await engine.dispose()

    diffs = asyncio.run(drift())
    assert diffs == [], f"trip_templates drifts from the model: {diffs}"
