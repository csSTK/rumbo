# ruff: noqa: S608
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run

COLUMN_SQL = (
    "SELECT is_nullable || ' ' || data_type || ' ' || column_default "
    "FROM information_schema.columns "
    "WHERE table_name = 'trip_share_links' AND column_name = 'include_wishlist'"
)


def test_include_wishlist_is_added_not_null_false_dropped_on_downgrade_and_readded(
    database_url: str,
) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0051")
    assert asyncio.run(_run(url, COLUMN_SQL)) == []
    trip_id = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip_id}', 'T', 'road_trip')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO trip_share_links (id, trip_id, token_hash) "
            f"VALUES ('{uuid.uuid4()}', '{trip_id}', '{'a' * 64}')",
        )
    )

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, COLUMN_SQL)) == ["NO boolean false"]
    assert asyncio.run(_run(url, "SELECT include_wishlist FROM trip_share_links")) == ["False"]

    command.downgrade(config, "0051")
    assert asyncio.run(_run(url, COLUMN_SQL)) == []

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, COLUMN_SQL)) == ["NO boolean false"]
    assert asyncio.run(_run(url, "SELECT include_wishlist FROM trip_share_links")) == ["False"]
