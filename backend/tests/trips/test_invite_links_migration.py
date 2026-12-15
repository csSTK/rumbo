# ruff: noqa: S608
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

# conname, contype and (for foreign keys) ON DELETE: a = no action, c = cascade, n = set null.
INVITE_LINK_CONSTRAINTS = (
    "ck_trip_invite_links_max_uses c -, "
    "ck_trip_invite_links_role c -, "
    "ck_trip_invite_links_use_count c -, "
    "fk_trip_invite_links_created_by_user_id_users f n, "
    "fk_trip_invite_links_trip_id_trips f c, "
    "pk_trip_invite_links p -, "
    "uq_trip_invite_links_token_hash u -"
)
INVITE_LINK_INDEXES = (
    "ix_trip_invite_links_trip_id, pk_trip_invite_links, "
    "uq_trip_invite_links_one_active, uq_trip_invite_links_token_hash"
)


def _config(database_url: str) -> tuple[Config, str]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config, url


def test_invite_links_migration_upgrades_and_downgrades(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "0070")
    assert "trip_invite_links" not in _tables(url)
    command.upgrade(config, "0071")
    assert "trip_invite_links" in _tables(url)
    command.downgrade(config, "0070")
    assert "trip_invite_links" not in _tables(url)
    cols = "SELECT column_name FROM information_schema.columns WHERE table_name = 'trip_members'"
    assert "joined_via_link_id" not in asyncio.run(_run(url, cols))
    command.upgrade(config, "head")
    assert "trip_invite_links" in _tables(url)
    assert "joined_via_link_id" in asyncio.run(_run(url, cols))


def test_invite_links_constraints_and_indexes_have_expected_names(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "head")
    constraints_sql = (
        "SELECT string_agg(conname || ' ' || contype::text || ' ' "
        "|| CASE WHEN contype = 'f' THEN confdeltype::text ELSE '-' END, ', ' ORDER BY conname) "
        "FROM pg_constraint WHERE conrelid = 'trip_invite_links'::regclass"
    )
    indexes_sql = (
        "SELECT string_agg(indexname, ', ' ORDER BY indexname) "
        "FROM pg_indexes WHERE tablename = 'trip_invite_links'"
    )
    assert asyncio.run(_run(url, constraints_sql)) == [INVITE_LINK_CONSTRAINTS]
    assert asyncio.run(_run(url, indexes_sql)) == [INVITE_LINK_INDEXES]
    member_fk = (
        "SELECT conname || ' ' || confdeltype::text FROM pg_constraint "
        "WHERE conname = 'fk_trip_members_joined_via_link_id_trip_invite_links'"
    )
    assert asyncio.run(_run(url, member_fk)) == [
        "fk_trip_members_joined_via_link_id_trip_invite_links n"
    ]


def test_invite_links_migration_keeps_existing_rows_and_downgrade_drops_member_joined(
    database_url: str,
) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "0070")
    user, trip = uuid.uuid4(), uuid.uuid4()
    for sql in (
        f"INSERT INTO users (id, email, inbox_token) VALUES ('{user}', 'a@example.com', 'tok')",
        f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')",
        f"INSERT INTO trip_members (trip_id, user_id, role) VALUES ('{trip}', '{user}', 'owner')",
        "INSERT INTO notifications (id, user_id, kind) "
        f"VALUES ('{uuid.uuid4()}', '{user}', 'poll_started')",
    ):
        asyncio.run(_run(url, sql))

    command.upgrade(config, "0071")
    assert asyncio.run(
        _run(
            url,
            "SELECT role || ' ' || coalesce(joined_via_link_id::text, 'null') FROM trip_members",
        )
    ) == ["owner null"]
    asyncio.run(
        _run(
            url,
            "INSERT INTO notifications (id, user_id, kind) VALUES "
            f"('{uuid.uuid4()}', '{user}', 'member_joined')",
        )
    )
    command.downgrade(config, "0070")
    assert asyncio.run(_run(url, "SELECT kind FROM notifications")) == ["poll_started"]
    assert asyncio.run(_run(url, "SELECT role FROM trip_members")) == ["owner"]
