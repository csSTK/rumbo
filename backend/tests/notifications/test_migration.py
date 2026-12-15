# ruff: noqa: S608
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

NOTIFICATION_CONSTRAINTS = {
    "ck_notifications_kind",
    "ck_notifications_push_attempts_non_negative",
    "fk_notifications_user_id_users",
    "fk_notifications_trip_id_trips",
}
SUBSCRIPTION_CONSTRAINTS = {
    "uq_push_subscriptions_endpoint",
    "fk_push_subscriptions_user_id_users",
}


def _constraints(url: str) -> set[str]:
    return set(asyncio.run(_run(url, "SELECT conname FROM pg_constraint")))


def test_notifications_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert {"notifications", "push_subscriptions"} <= _tables(url)
    found = _constraints(url)
    assert NOTIFICATION_CONSTRAINTS <= found, sorted(found)
    assert SUBSCRIPTION_CONSTRAINTS <= found, sorted(found)
    command.downgrade(config, "0027")
    assert {"notifications", "push_subscriptions"}.isdisjoint(_tables(url))
    assert "stays" in _tables(url)
    command.upgrade(config, "head")
    assert {"notifications", "push_subscriptions"} <= _tables(url)


def test_push_mutes_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "notification_push_mutes" in _tables(url)
    command.downgrade(config, "0033")
    assert "notification_push_mutes" not in _tables(url)
    assert "notifications" in _tables(url)
    command.upgrade(config, "head")
    assert "notification_push_mutes" in _tables(url)


def test_reminders_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0069")
    assert "reminder_ledger" not in _tables(url)
    command.upgrade(config, "0070")
    assert "reminder_ledger" in _tables(url)
    user = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO users (id, email, inbox_token) VALUES ('{user}', 'a@example.com', 'tok')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO notifications (id, user_id, kind) VALUES "
            f"('{uuid.uuid4()}', '{user}', 'check_in'), "
            f"('{uuid.uuid4()}', '{user}', 'poll_started')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO notification_push_mutes (id, user_id, kind_group) VALUES "
            f"('{uuid.uuid4()}', '{user}', 'reminders'), "
            f"('{uuid.uuid4()}', '{user}', 'settle_up')",
        )
    )
    command.downgrade(config, "0069")
    assert "reminder_ledger" not in _tables(url)
    assert asyncio.run(_run(url, "SELECT kind FROM notifications")) == ["poll_started"]
    assert asyncio.run(_run(url, "SELECT kind_group FROM notification_push_mutes")) == ["settle_up"]
    command.upgrade(config, "head")
    assert "reminder_ledger" in _tables(url)


def test_member_joined_kind_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0071")
    user = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO users (id, email, inbox_token) VALUES ('{user}', 'a@example.com', 'tok')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO notifications (id, user_id, kind) VALUES "
            f"('{uuid.uuid4()}', '{user}', 'member_joined'), "
            f"('{uuid.uuid4()}', '{user}', 'trip_invite')",
        )
    )
    command.downgrade(config, "0070")
    assert asyncio.run(_run(url, "SELECT kind FROM notifications")) == ["trip_invite"]
