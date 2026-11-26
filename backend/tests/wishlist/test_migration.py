import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

WISHLIST_TABLES = {"wishlist_items"}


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


def test_wishlist_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "0048")
    assert not (WISHLIST_TABLES & _tables(url))

    command.upgrade(config, "head")
    assert WISHLIST_TABLES <= _tables(url)

    command.downgrade(config, "0048")
    assert not (WISHLIST_TABLES & _tables(url))
    assert "trips" in _tables(url)

    command.upgrade(config, "head")
    assert WISHLIST_TABLES <= _tables(url)


def test_wishlist_migration_creates_indexes_and_constraints(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    indexes = _rows(
        url,
        "SELECT indexdef FROM pg_indexes WHERE tablename = 'wishlist_items' "
        "AND indexname = 'uq_wishlist_items_trip_id_position'",
    )
    assert len(indexes) == 1
    definition = next(iter(indexes))
    assert "UNIQUE" in definition and "trip_id" in definition and "position" in definition
    assert "deleted_at IS NULL" in definition

    assert "ix_wishlist_items_trip_id" in _rows(
        url, "SELECT indexname FROM pg_indexes WHERE tablename = 'wishlist_items'"
    )

    checks = _rows(
        url,
        "SELECT conname::text FROM pg_constraint "
        "WHERE conrelid = 'wishlist_items'::regclass AND contype = 'c'",
    )
    assert checks == {
        "ck_wishlist_items_position",
        "ck_wishlist_items_note_length",
        "ck_wishlist_items_category_length",
    }

    foreign_keys = _rows(
        url,
        "SELECT conname::text || ':' || confdeltype::text FROM pg_constraint "
        "WHERE contype = 'f' AND conrelid = 'wishlist_items'::regclass",
    )
    # confdeltype: c = CASCADE, n = SET NULL, a = NO ACTION
    assert foreign_keys == {
        "fk_wishlist_items_trip_id_trips:c",
        "fk_wishlist_items_place_id_places:a",
        "fk_wishlist_items_added_by_user_id_users:n",
    }


def test_wishlist_model_matches_migrated_schema(database_url: str) -> None:
    # Autogenerate drift for wishlist_items only: other tables may drift and are filtered out.
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext
    from sqlalchemy.ext.asyncio import create_async_engine

    import rumbo.auth.models  # noqa: F401  (FK targets for the metadata)
    import rumbo.trips.models  # noqa: F401  (FK targets for the metadata)
    import rumbo.wishlist.models  # noqa: F401  (registers wishlist_items)
    from rumbo.common.db import Base

    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    def only_wishlist(obj: object, name: str | None, type_: str, *args: object) -> bool:
        return type_ != "table" or name == "wishlist_items"

    async def drift() -> list[object]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:

                def compare(sync_conn: object) -> list[object]:
                    context = MigrationContext.configure(
                        sync_conn,  # type: ignore[arg-type]
                        opts={"compare_type": True, "include_object": only_wishlist},
                    )
                    return list(compare_metadata(context, Base.metadata))

                return await conn.run_sync(compare)  # type: ignore[arg-type]
        finally:
            await engine.dispose()

    diffs = asyncio.run(drift())
    assert diffs == [], f"wishlist_items drifts from the model: {diffs}"
