# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def test_english_fallback_names_of_unnamed_pois_are_cleared(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "0086")

    rows = {
        "unnamed": ("Dump station", "dump_station", "osm:node/1"),
        "named": ("Camping Sol", "campsite", "osm:node/2"),
        "same-label-other-category": ("Dump station", "campsite", "osm:node/3"),
        "geocoder": ("Hotel", "hotel", "maptiler:poi.4"),
    }
    for name_, category, ref in rows.values():
        asyncio.run(
            _run(
                url,
                "INSERT INTO places (id, name, location, country_code, timezone, category, "
                f"external_ref) VALUES ('{uuid.uuid4()}', '{name_}', "
                "ST_SetSRID(ST_MakePoint(-9.1, 38.7), 4326)::geography, 'PT', 'UTC', "
                f"'{category}', '{ref}')",
            )
        )

    command.upgrade(config, "0087")
    got = asyncio.run(_run(url, "SELECT external_ref || '=' || name || '|' || version FROM places"))
    assert sorted(got) == [
        "maptiler:poi.4=Hotel|1",
        "osm:node/1=|2",  # cleared and bumped so clients pull it
        "osm:node/2=Camping Sol|1",
        "osm:node/3=Dump station|1",
    ]
    assert set(asyncio.run(_run(url, "SELECT names::text FROM places"))) == {"{}"}

    command.downgrade(config, "0086")
    got = asyncio.run(_run(url, "SELECT name FROM places WHERE external_ref = 'osm:node/1'"))
    assert got == ["Dump station"]
