import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, TRIP_TABLES, _run, _tables

HOLIDAY_TABLES = {"holiday_fetches", "public_holidays"}


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _rows(url: str, sql: str) -> set[str]:
    return set(asyncio.run(_run(url, sql)))


def _scratch_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def test_holidays_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "0057")
    assert not (HOLIDAY_TABLES & _tables(url))

    command.upgrade(config, "head")
    assert HOLIDAY_TABLES <= _tables(url)

    command.downgrade(config, "0057")
    assert not (HOLIDAY_TABLES & _tables(url))
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert HOLIDAY_TABLES <= _tables(url)


def test_holidays_migration_creates_unique_and_lookup_indexes(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    # "unique|col,col" per index, columns in index order.
    def index_shape(table: str, index: str) -> set[str]:
        return _rows(
            url,
            "SELECT CASE WHEN i.indisunique THEN 'unique' ELSE 'plain' END || '|' || "  # noqa: S608 (test-only, constant names)
            "string_agg(a.attname::text, ',' ORDER BY k.ord) "
            "FROM pg_index i "
            "CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) "
            "JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum "
            f"WHERE i.indrelid = '{table}'::regclass AND i.indexrelid = '{index}'::regclass "
            "GROUP BY i.indisunique",
        )

    assert index_shape("holiday_fetches", "uq_holiday_fetches_country_year") == {
        "unique|country,year"
    }
    assert index_shape("public_holidays", "uq_public_holidays_country_date_local_name") == {
        "unique|country,date,local_name"
    }
    assert index_shape("public_holidays", "ix_public_holidays_country_date") == {
        "plain|country,date"
    }


# Reflection warns about PostGIS columns of unrelated tables; the holiday tables have none.
@pytest.mark.filterwarnings("ignore:Did not recognize type .geography.")
def test_holidays_model_matches_migrated_schema(database_url: str) -> None:
    # Autogenerate drift for the holiday tables only: every other table is filtered out.
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext
    from sqlalchemy import MetaData
    from sqlalchemy.ext.asyncio import create_async_engine

    from rumbo.holidays.models import HolidayFetch, PublicHoliday

    # Only the holiday tables go into the compared metadata, so no other table is compared.
    metadata = MetaData()
    for model in (HolidayFetch, PublicHoliday):
        model.__table__.to_metadata(metadata)

    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    def only_holidays(
        obj: object, name: str | None, type_: str, reflected: bool, compare_to: object
    ) -> bool:
        if type_ == "table":
            return name in HOLIDAY_TABLES
        table = getattr(obj, "table", None)
        if table is None:
            table = getattr(compare_to, "table", None)
        return table is not None and table.name in HOLIDAY_TABLES

    async def drift() -> list[object]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:

                def compare(sync_conn: object) -> list[object]:
                    context = MigrationContext.configure(
                        sync_conn,  # type: ignore[arg-type]
                        opts={"compare_type": True, "include_object": only_holidays},
                    )
                    return list(compare_metadata(context, metadata))

                return await conn.run_sync(compare)
        finally:
            await engine.dispose()

    diffs = asyncio.run(drift())
    assert diffs == [], f"holiday tables drift from the model: {diffs}"
