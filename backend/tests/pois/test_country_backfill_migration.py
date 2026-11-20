# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def test_backfill_resolves_zz_places_and_leaves_the_rest(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "0045")

    rows = {
        "lisbon": (-9.1, 38.7, "ZZ"),  # resolves to PT
        "sea": (-30.0, 30.0, "ZZ"),  # open sea: stays ZZ
        "known": (-9.1, 38.7, "MC"),  # not ZZ: untouched
    }
    for key, (lon, lat, cc) in rows.items():
        asyncio.run(
            _run(
                url,
                "INSERT INTO places (id, name, location, country_code, timezone, external_ref) "
                f"VALUES ('{uuid.uuid4()}', 'P', "
                f"ST_SetSRID(ST_MakePoint({lon}, {lat}), 4326)::geography, '{cc}', "
                f"'UTC', 'osm:node/{key}')",
            )
        )

    before = asyncio.run(_run(url, "SELECT external_ref || '|' || updated_at FROM places"))
    command.upgrade(config, "0046")
    got = asyncio.run(_run(url, "SELECT external_ref || '=' || country_code FROM places"))
    assert sorted(got) == ["osm:node/known=MC", "osm:node/lisbon=PT", "osm:node/sea=ZZ"]
    # The synced row is bumped so clients pulling by (updated_at, id) get the new country.
    versions = asyncio.run(_run(url, "SELECT external_ref || '=' || version FROM places"))
    assert sorted(versions) == ["osm:node/known=1", "osm:node/lisbon=2", "osm:node/sea=1"]
    after = asyncio.run(_run(url, "SELECT external_ref || '|' || updated_at FROM places"))
    changed = {a.split("|")[0] for a in after} - {a.split("|")[0] for a in set(after) & set(before)}
    assert changed == {"osm:node/lisbon"}

    command.downgrade(config, "0045")  # no-op: the old value is not recoverable
    sql = "SELECT country_code FROM places WHERE external_ref LIKE '%lisbon'"
    got = asyncio.run(_run(url, sql))
    assert got == ["PT"]
