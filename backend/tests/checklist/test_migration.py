import asyncio
import uuid
from datetime import UTC, datetime

from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from tests.helpers.migrations import BACKEND_DIR, TRIP_TABLES, _run, _tables

CHECKLIST_TABLES = {"checklist_items"}


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _scratch_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def test_checklist_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "head")
    assert CHECKLIST_TABLES <= _tables(url)

    command.downgrade(config, "0029")
    assert not (CHECKLIST_TABLES & _tables(url))
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert CHECKLIST_TABLES <= _tables(url)


def test_checklist_position_index_is_partial_on_live_rows(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    async def index_def() -> str:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                row = await conn.execute(
                    text(
                        "SELECT indexdef FROM pg_indexes "
                        "WHERE tablename = 'checklist_items' "
                        "AND indexname = 'uq_checklist_items_trip_id_position'"
                    )
                )
                return str(row.scalar_one())
        finally:
            await engine.dispose()

    definition = asyncio.run(index_def())
    assert "UNIQUE" in definition
    assert "trip_id" in definition and "position" in definition
    assert "deleted_at IS NULL" in definition
    assert "private_user_id IS NULL" in definition


def test_checklist_private_position_index_is_per_owner(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    async def index_def() -> str:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                row = await conn.execute(
                    text(
                        "SELECT indexdef FROM pg_indexes "
                        "WHERE tablename = 'checklist_items' "
                        "AND indexname = 'uq_checklist_items_private_position'"
                    )
                )
                return str(row.scalar_one())
        finally:
            await engine.dispose()

    definition = asyncio.run(index_def())
    assert "UNIQUE" in definition and 'private_user_id, "position"' in definition
    assert "deleted_at IS NULL" in definition and "private_user_id IS NOT NULL" in definition


def test_resequencing_migration_splits_existing_positions(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)
    command.upgrade(config, "0052")
    ids = {k: uuid.uuid4() for k in ("trip", "u1", "s0", "p0", "s1", "p1", "gone")}

    async def seed() -> None:
        for sql in (
            "INSERT INTO users (id, email, inbox_token) "
            f"VALUES ('{ids['u1']}', 'm@example.com', 'tok179')",
            "INSERT INTO trips (id, title, travel_style) "
            f"VALUES ('{ids['trip']}', 'T', 'road_trip')",
            "INSERT INTO trip_members (trip_id, user_id, role) VALUES "
            f"('{ids['trip']}', '{ids['u1']}', 'owner')",
        ):
            await _run(url, sql)
        # one mixed sequence 0..4: shared, private, shared, private, deleted shared
        for key, pos, private, deleted in (
            ("s0", 0, False, False),
            ("p0", 1, True, False),
            ("s1", 2, False, False),
            ("p1", 3, True, False),
            ("gone", 4, False, True),
        ):
            owner = f"'{ids['u1']}'" if private else "NULL"
            await _run(
                url,
                "INSERT INTO checklist_items (id, trip_id, title, position, assignee_user_id, "
                f"private_user_id, deleted_at) VALUES ('{ids[key]}', '{ids['trip']}', '{key}', "
                f"{pos}, {owner}, {owner}, {'now()' if deleted else 'NULL'})",
            )

    asyncio.run(seed())
    command.upgrade(config, "head")

    async def positions() -> dict[str, int]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                rows = await conn.execute(
                    text("SELECT title, position FROM checklist_items WHERE deleted_at IS NULL")
                )
                return {str(r[0]): int(r[1]) for r in rows}
        finally:
            await engine.dispose()

    assert asyncio.run(positions()) == {"s0": 0, "s1": 1, "p0": 0, "p1": 1}


def test_ever_shared_migration_backfills_shared_items_only(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)
    command.upgrade(config, "0053")
    ids = {k: uuid.uuid4() for k in ("trip", "u1", "shared", "private", "gone")}

    async def seed() -> None:
        for sql in (
            "INSERT INTO users (id, email, inbox_token) "
            f"VALUES ('{ids['u1']}', 'm@example.com', 'tok45')",
            "INSERT INTO trips (id, title, travel_style) "
            f"VALUES ('{ids['trip']}', 'T', 'road_trip')",
            "INSERT INTO trip_members (trip_id, user_id, role) VALUES "
            f"('{ids['trip']}', '{ids['u1']}', 'owner')",
        ):
            await _run(url, sql)
        for key, pos, private in (("shared", 0, False), ("private", 0, True), ("gone", 1, False)):
            owner = f"'{ids['u1']}'" if private else "NULL"
            deleted = "now()" if key == "gone" else "NULL"
            await _run(
                url,
                "INSERT INTO checklist_items (id, trip_id, title, position, assignee_user_id, "
                f"private_user_id, deleted_at) VALUES ('{ids[key]}', '{ids['trip']}', '{key}', "
                f"{pos}, {owner}, {owner}, {deleted})",
            )

    asyncio.run(seed())
    command.upgrade(config, "head")

    async def read() -> dict[str, bool]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                rows = await conn.execute(text("SELECT title, ever_shared FROM checklist_items"))
                return {str(r[0]): bool(r[1]) for r in rows}
        finally:
            await engine.dispose()

    assert asyncio.run(read()) == {"shared": True, "private": False, "gone": True}
    command.downgrade(config, "0053")
    command.upgrade(config, "head")


def test_checklist_check_constraints_are_named(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    async def constraint_names() -> set[str]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                rows = await conn.execute(
                    text(
                        "SELECT conname FROM pg_constraint "
                        "WHERE conrelid = 'checklist_items'::regclass AND contype = 'c'"
                    )
                )
                return {str(r[0]) for r in rows}
        finally:
            await engine.dispose()

    names = asyncio.run(constraint_names())
    assert "ck_checklist_items_checked_by_needs_checked_at" in names
    assert "ck_checklist_items_checked_together" not in names


def test_checklist_quantity_migration_adds_and_drops_column(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    async def columns() -> set[str]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                rows = await conn.execute(
                    text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name = 'checklist_items'"
                    )
                )
                return {str(r[0]) for r in rows}
        finally:
            await engine.dispose()

    command.upgrade(config, "head")
    assert "quantity" in asyncio.run(columns())
    command.downgrade(config, "0034")
    assert "quantity" not in asyncio.run(columns())
    command.upgrade(config, "head")
    assert "quantity" in asyncio.run(columns())


def test_checklist_private_migration_adds_and_drops_column(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    async def state() -> tuple[set[str], set[str], set[str]]:
        engine = create_async_engine(url)
        try:
            async with engine.connect() as conn:
                cols = await conn.execute(
                    text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name = 'checklist_items'"
                    )
                )
                cons = await conn.execute(
                    text(
                        "SELECT conname FROM pg_constraint "
                        "WHERE conrelid = 'checklist_items'::regclass"
                    )
                )
                idx = await conn.execute(
                    text("SELECT indexname FROM pg_indexes WHERE tablename = 'checklist_items'")
                )
                return (
                    {str(r[0]) for r in cols},
                    {str(r[0]) for r in cons},
                    {str(r[0]) for r in idx},
                )
        finally:
            await engine.dispose()

    command.upgrade(config, "head")
    cols, cons, idx = asyncio.run(state())
    assert "private_user_id" in cols
    assert "ck_checklist_items_private_is_assigned" in cons
    assert "fk_checklist_items_trip_id_private_user_id_trip_members" in cons
    assert "ix_checklist_items_trip_id_private_user_id" in idx

    command.downgrade(config, "0046")
    cols, cons, idx = asyncio.run(state())
    assert "private_user_id" not in cols
    assert "ck_checklist_items_private_is_assigned" not in cons
    assert "ix_checklist_items_trip_id_private_user_id" not in idx

    command.upgrade(config, "head")
    assert "private_user_id" in asyncio.run(state())[0]


# ruff: noqa: S608  (seed SQL built from uuids generated in the test)
def test_category_key_migration_maps_labels_and_keeps_custom_text(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)
    command.upgrade(config, "0047")
    uid, tid = uuid.uuid4(), uuid.uuid4()
    cats = {"a": "Kleidung", "b": "  Clothes ", "c": "Surf gear", "d": "documents", "e": None}

    async def seed_and_read(sql: list[str] | None, read: str) -> list[str]:
        engine = create_async_engine(url)
        try:
            async with engine.begin() as conn:
                for stmt in sql or []:
                    await conn.execute(text(stmt))
                rows = await conn.execute(text(read))
                return [f"{r[0]}={r[1]}" for r in rows]
        finally:
            await engine.dispose()

    inserts = [
        f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', 'p@example.com', 'tok')",
        f"INSERT INTO trips (id, title, travel_style) VALUES ('{tid}', 'T', 'road_trip')",
    ]
    for n, (tag, cat) in enumerate(cats.items()):
        value = "NULL" if cat is None else f"'{cat}'"
        inserts.append(
            "INSERT INTO checklist_items (id, trip_id, title, category, position) "
            f"VALUES ('{uuid.uuid4()}', '{tid}', '{tag}', {value}, {n})"
        )
    read = "SELECT title, coalesce(category, 'NULL') FROM checklist_items ORDER BY title"
    asyncio.run(seed_and_read(inserts, read))

    command.upgrade(config, "0048")
    got = asyncio.run(seed_and_read(None, read))
    assert got == ["a=clothes", "b=clothes", "c=Surf gear", "d=documents", "e=NULL"]
    versions = asyncio.run(
        seed_and_read(None, "SELECT title, version FROM checklist_items ORDER BY title")
    )
    assert versions == ["a=2", "b=2", "c=1", "d=1", "e=1"]

    command.downgrade(config, "0047")  # no-op
    assert asyncio.run(seed_and_read(None, read)) == got


def _select(
    url: str, sql: str, params: dict[str, object] | None = None
) -> list[tuple[object, ...]]:
    async def run() -> list[tuple[object, ...]]:
        engine = create_async_engine(url)
        try:
            async with engine.begin() as conn:
                result = await conn.execute(text(sql), params or {})
                return [tuple(r) for r in result]
        finally:
            await engine.dispose()

    return asyncio.run(run())


def test_checklist_downgrade_merges_positions_into_one_sequence_per_trip(
    database_url: str,
) -> None:
    url = _scratch_url(database_url)
    config = _config(url)
    command.upgrade(config, "head")

    trip = uuid.uuid4()
    # Owners sort by uuid text, the order the downgrade uses for private items.
    first, second = sorted((uuid.uuid4(), uuid.uuid4()), key=str)
    _select(
        url,
        "INSERT INTO users (id, email, inbox_token) VALUES "
        "(:a, 'a@example.com', 'tok-a'), (:b, 'b@example.com', 'tok-b') RETURNING id",
        {"a": first, "b": second},
    )
    _select(
        url,
        "INSERT INTO trips (id, title, travel_style) VALUES (:t, 'T', 'road_trip') RETURNING id",
        {"t": trip},
    )
    _select(
        url,
        "INSERT INTO trip_members (trip_id, user_id, role) VALUES "
        "(:t, :a, 'owner'), (:t, :b, 'editor') RETURNING trip_id",
        {"t": trip, "a": first, "b": second},
    )
    # Overlapping per-space positions: shared and both owners' private items all start at 0.
    rows = [
        ("shared-b", 1, None, False),
        ("shared-a", 0, None, False),
        ("first-b", 1, first, False),
        ("first-a", 0, first, False),
        ("second-a", 0, second, False),
        ("second-b", 1, second, False),
        ("gone", 0, None, True),
    ]
    for title, pos, owner, deleted in rows:
        _select(
            url,
            "INSERT INTO checklist_items (id, trip_id, title, position, assignee_user_id, "
            "private_user_id, deleted_at) VALUES (:id, :t, :title, :pos, :owner, :owner, "
            + ("now()" if deleted else "NULL")
            + ") RETURNING id",
            {"id": uuid.uuid4(), "t": trip, "title": title, "pos": pos, "owner": owner},
        )

    command.downgrade(config, "0052")

    live = _select(
        url,
        "SELECT title, position, version FROM checklist_items "
        "WHERE deleted_at IS NULL ORDER BY position",
    )
    assert [(r[0], r[1]) for r in live] == [
        ("shared-a", 0),
        ("shared-b", 1),
        ("first-a", 2),
        ("first-b", 3),
        ("second-a", 4),
        ("second-b", 5),
    ]
    versions = {str(r[0]): int(str(r[2])) for r in live}
    assert versions["first-a"] == 2  # moved rows get a version bump
    assert versions["shared-a"] == 1  # unchanged rows keep their version

    indexes = {
        str(r[0]): str(r[1])
        for r in _select(
            url,
            "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'checklist_items'",
        )
    }
    assert "uq_checklist_items_trip_id_position" in indexes
    assert "UNIQUE" in indexes["uq_checklist_items_trip_id_position"]
    assert "deleted_at IS NULL" in indexes["uq_checklist_items_trip_id_position"]
    assert "private_user_id" not in indexes["uq_checklist_items_trip_id_position"]
    assert "uq_checklist_items_private_position" not in indexes

    command.upgrade(config, "head")

    resequenced = _select(
        url,
        "SELECT title, position FROM checklist_items WHERE deleted_at IS NULL "
        "ORDER BY (private_user_id IS NOT NULL), private_user_id, position",
    )
    assert [(r[0], r[1]) for r in resequenced] == [
        ("shared-a", 0),
        ("shared-b", 1),
        ("first-a", 0),
        ("first-b", 1),
        ("second-a", 0),
        ("second-b", 1),
    ]


def test_ever_shared_backfill_marks_provably_shared_items(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)
    command.upgrade(config, "0068")
    trip, owner, other = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    _select(
        url,
        "INSERT INTO users (id, email, inbox_token) VALUES "
        "(:a, 'a@example.com', 'tok-a'), (:b, 'b@example.com', 'tok-b') RETURNING id",
        {"a": owner, "b": other},
    )
    _select(
        url,
        "INSERT INTO trips (id, title, travel_style) VALUES (:t, 'T', 'road_trip') RETURNING id",
        {"t": trip},
    )
    _select(
        url,
        "INSERT INTO trip_members (trip_id, user_id, role) VALUES "
        "(:t, :a, 'owner'), (:t, :b, 'editor') RETURNING trip_id",
        {"t": trip, "a": owner, "b": other},
    )
    old = datetime(2026, 11, 10, tzinfo=UTC)
    new = datetime(2026, 12, 1, tzinfo=UTC)
    # title, created_at, private owner, checked by, ever_shared, deleted
    rows = [
        ("old-private", old, owner, None, False, False),
        ("old-blanked", old, None, None, False, True),
        ("new-checked-by-other", new, owner, other, False, False),
        ("new-checked-by-owner", new, owner, owner, False, False),
        ("new-unchecked", new, owner, None, False, False),
        ("new-blanked", new, None, None, False, True),
        ("old-shared-true", old, None, None, True, False),
        ("new-shared-true", new, owner, None, True, False),
    ]
    for pos, (title, created, private, checked, shared, deleted) in enumerate(rows):
        _select(
            url,
            "INSERT INTO checklist_items (id, trip_id, title, position, assignee_user_id, "
            "private_user_id, checked_by_user_id, checked_at, ever_shared, created_at, "
            "updated_at, deleted_at) VALUES (:id, :t, :title, :pos, :priv, :priv, :chk, "
            "CASE WHEN CAST(:chk AS uuid) IS NULL THEN NULL ELSE now() END, :shared, "
            "CAST(:created AS timestamptz), CAST(:created AS timestamptz), "
            + ("now()" if deleted else "NULL")
            + ") RETURNING id",
            {
                "id": uuid.uuid4(),
                "t": trip,
                "title": title,
                "pos": pos,
                "priv": private,
                "chk": checked,
                "shared": shared,
                "created": created,
            },
        )

    def read() -> dict[str, tuple[bool, bool, int]]:
        return {
            str(r[0]): (bool(r[1]), bool(r[2]), int(str(r[3])))
            for r in _select(
                url,
                "SELECT title, ever_shared, updated_at > CAST('2026-12-02' AS timestamptz), "
                "version FROM checklist_items",
            )
        }

    command.upgrade(config, "0069")
    assert read() == {
        "old-private": (True, True, 2),
        "old-blanked": (True, True, 2),
        "new-checked-by-other": (True, True, 2),
        "new-checked-by-owner": (False, False, 1),
        "new-unchecked": (False, False, 1),
        "new-blanked": (False, False, 1),
        "old-shared-true": (True, False, 1),
        "new-shared-true": (True, False, 1),
    }
    command.downgrade(config, "0068")
    assert read()["old-private"][0] is True  # monotonic: downgrade keeps the flag
    command.upgrade(config, "head")
