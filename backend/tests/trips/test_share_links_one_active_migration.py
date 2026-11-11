import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run
from tests.trips.test_migration import BACKEND_DIR


def test_one_active_link_migration_revokes_all_but_newest(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0022")
    tid, other = uuid.uuid4(), uuid.uuid4()
    # Throwaway database, fixed UUID literals only. Before 0023 nothing stopped two active links.
    statements = [
        f"INSERT INTO trips (id, title, travel_style) VALUES ('{tid}', 'T', 'road_trip')",  # noqa: S608
        f"INSERT INTO trips (id, title, travel_style) VALUES ('{other}', 'O', 'road_trip')",  # noqa: S608
        "INSERT INTO trip_share_links (id, trip_id, token_hash, created_at, updated_at) VALUES "  # noqa: S608
        f"('{uuid.uuid4()}', '{tid}', '{'a' * 64}', now() - interval '2 minutes', now())",  # noqa: S608
        "INSERT INTO trip_share_links (id, trip_id, token_hash, created_at, updated_at) VALUES "  # noqa: S608
        f"('{uuid.uuid4()}', '{tid}', '{'b' * 64}', now() - interval '1 minute', now())",  # noqa: S608
        "INSERT INTO trip_share_links (id, trip_id, token_hash, created_at, updated_at) VALUES "  # noqa: S608
        f"('{uuid.uuid4()}', '{tid}', '{'c' * 64}', now(), now())",  # noqa: S608
        "INSERT INTO trip_share_links (id, trip_id, token_hash, created_at, updated_at) VALUES "  # noqa: S608
        f"('{uuid.uuid4()}', '{other}', '{'d' * 64}', now(), now())",  # noqa: S608
    ]
    for sql in statements:
        asyncio.run(_run(url, sql))

    command.upgrade(config, "head")
    active_sql = (
        "SELECT string_agg(token_hash, ',' ORDER BY token_hash) FROM trip_share_links "  # noqa: S608
        f"WHERE revoked_at IS NULL AND trip_id = '{tid}'"  # noqa: S608
    )
    other_sql = (
        "SELECT string_agg(token_hash, ',' ORDER BY token_hash) FROM trip_share_links "  # noqa: S608
        f"WHERE revoked_at IS NULL AND trip_id = '{other}'"  # noqa: S608
    )
    # Only the newest active link of the trip survives; the other trip is untouched.
    assert asyncio.run(_run(url, active_sql)) == ["c" * 64]
    assert asyncio.run(_run(url, other_sql)) == ["d" * 64]
    revoked_sql = (
        "SELECT count(*) FROM trip_share_links WHERE revoked_at IS NOT NULL "  # noqa: S608
        f"AND trip_id = '{tid}'"  # noqa: S608
    )
    assert asyncio.run(_run(url, revoked_sql)) == ["2"]
