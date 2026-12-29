import asyncio
from logging.config import fileConfig

from alembic import context
from sqlalchemy import pool
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import create_async_engine

from rumbo.ai_settings import models as _ai_settings_models  # noqa: F401  (registers tables)
from rumbo.assistant import models as _assistant_models  # noqa: F401  (registers tables)
from rumbo.auth import models as _auth_models  # noqa: F401  (registers tables)
from rumbo.bookings import models as _bookings_models  # noqa: F401  (registers tables)
from rumbo.budget import models as _budget_models  # noqa: F401  (registers tables)
from rumbo.calendar_feeds import models as _calendar_feeds_models  # noqa: F401  (registers tables)
from rumbo.calendar_sync import models as _calendar_sync_models  # noqa: F401  (registers tables)
from rumbo.checklist import models as _checklist_models  # noqa: F401  (registers tables)
from rumbo.common.db import Base
from rumbo.config import get_settings
from rumbo.documents import models as _documents_models  # noqa: F401  (registers tables)
from rumbo.holidays import models as _holidays_models  # noqa: F401  (registers tables)
from rumbo.journal import models as _journal_models  # noqa: F401  (registers tables)
from rumbo.notes import models as _notes_models  # noqa: F401  (registers tables)
from rumbo.notifications import models as _notifications_models  # noqa: F401  (registers tables)
from rumbo.planner import models as _planner_models  # noqa: F401  (registers tables)
from rumbo.pois import models as _pois_models  # noqa: F401  (registers tables)
from rumbo.polls import models as _polls_models  # noqa: F401  (registers tables)
from rumbo.templates import models as _templates_models  # noqa: F401  (registers tables)
from rumbo.trips import models as _trips_models  # noqa: F401  (registers tables)
from rumbo.visited import models as _visited_models  # noqa: F401  (registers tables)
from rumbo.wishlist import models as _wishlist_models  # noqa: F401  (registers tables)

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name, disable_existing_loggers=False)

target_metadata = Base.metadata

# Tables that PostGIS creates itself, not part of the models. Autogenerate would otherwise emit a
# drop_table for them (`alembic check` always fails on a migrated database). Only spatial_ref_sys
# is needed: 0001 creates just the postgis extension, and autogenerate reflects only the public
# schema's tables (the tiger and topology schemas are not installed).
EXTENSION_TABLES = frozenset({"spatial_ref_sys"})


def include_object(obj: object, name: str | None, type_: str, *args: object) -> bool:
    return not (type_ == "table" and name in EXTENSION_TABLES)


def _database_url() -> str:
    # An explicit sqlalchemy.url (set by tests) wins over the configured DATABASE_URL.
    return config.get_main_option("sqlalchemy.url") or get_settings().require_database_url()


def run_migrations_offline() -> None:
    context.configure(
        url=_database_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        include_object=include_object,
    )
    with context.begin_transaction():
        context.run_migrations()


def _do_run_migrations(connection: Connection) -> None:
    context.configure(
        connection=connection, target_metadata=target_metadata, include_object=include_object
    )
    with context.begin_transaction():
        context.run_migrations()


async def _run_async_migrations() -> None:
    # TLS settings only apply to the configured database, not to an explicit test URL.
    explicit = bool(config.get_main_option("sqlalchemy.url"))
    engine = create_async_engine(
        _database_url(),
        poolclass=pool.NullPool,
        connect_args={} if explicit else get_settings().db_connect_args,
    )
    async with engine.connect() as connection:
        await connection.run_sync(_do_run_migrations)
    await engine.dispose()


def run_migrations_online() -> None:
    asyncio.run(_run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
