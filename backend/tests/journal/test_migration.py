import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from tests.helpers.migrations import BACKEND_DIR, TRIP_TABLES, _run, _tables

JOURNAL_TABLES = {"journal_entries", "journal_photos", "trip_tracks"}


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _scratch_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def _query(url: str, sql: str) -> list[str]:
    async def run() -> list[str]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                rows = await conn.execute(text(sql))
                return [str(r[0]) for r in rows]
        finally:
            await engine.dispose()

    return asyncio.run(run())


def test_journal_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "head")
    assert JOURNAL_TABLES <= _tables(url)

    command.downgrade(config, "0030")
    assert not (JOURNAL_TABLES & _tables(url))
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert JOURNAL_TABLES <= _tables(url)


def test_journal_tables_cascade_from_days_and_keep_user_fk_set_null(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    fks = _query(
        url,
        "SELECT tc.table_name || '.' || kcu.column_name || ' ' || rc.delete_rule "
        "FROM information_schema.table_constraints tc "
        "JOIN information_schema.key_column_usage kcu "
        "ON tc.constraint_name = kcu.constraint_name "
        "JOIN information_schema.referential_constraints rc "
        "ON rc.constraint_name = tc.constraint_name "
        "WHERE tc.constraint_type = 'FOREIGN KEY' "
        "AND tc.table_name IN ('journal_entries', 'journal_photos', 'trip_tracks')",
    )
    assert "journal_entries.day_id CASCADE" in fks
    assert "journal_photos.day_id CASCADE" in fks
    assert "trip_tracks.day_id CASCADE" in fks
    assert "journal_entries.author_user_id SET NULL" in fks
    assert "journal_photos.uploader_user_id SET NULL" in fks


def test_trip_tracks_geometry_is_geography_linestring_4326(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    rows = _query(
        url,
        "SELECT UPPER(type) || ' ' || srid::text FROM geography_columns "
        "WHERE f_table_name = 'trip_tracks' AND f_geography_column = 'geometry'",
    )
    assert rows == ["LINESTRING 4326"]


def test_journal_check_constraints_are_named(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    names = set(
        _query(
            url,
            "SELECT conname FROM pg_constraint "
            "WHERE conrelid IN ('journal_photos'::regclass, 'trip_tracks'::regclass) "
            "AND contype = 'c'",
        )
    )
    assert {
        "ck_journal_photos_content_type",
        "ck_journal_photos_width_positive",
        "ck_journal_photos_height_positive",
        "ck_trip_tracks_source",
        "ck_trip_tracks_point_count",
    } <= names
