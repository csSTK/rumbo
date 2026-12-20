# ruff: noqa: S608
import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError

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


def test_native_push_subscriptions_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "native_push_subscriptions" in _tables(url)
    found = _constraints(url)
    assert {
        "uq_native_push_subscriptions_token",
        "ck_native_push_subscriptions_platform",
        "fk_native_push_subscriptions_user_id_users",
        "fk_native_push_subscriptions_session_id_sessions",
    } <= found, sorted(found)

    uid, sid = uuid.uuid4(), uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', 'm@example.com', 'tok')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO sessions (id, user_id, session_hash, expires_at) "
            f"VALUES ('{sid}', '{uid}', 'h', now() + interval '1 day')",
        )
    )

    def insert(token: str, platform: str = "android") -> None:
        asyncio.run(
            _run(
                url,
                "INSERT INTO native_push_subscriptions (id, user_id, session_id, platform, token)"
                f" VALUES ('{uuid.uuid4()}', '{uid}', '{sid}', '{platform}', '{token}')",
            )
        )

    def count() -> int:
        return int(asyncio.run(_run(url, "SELECT count(*) FROM native_push_subscriptions"))[0])

    insert("t1")
    for bad in (lambda: insert("t1"), lambda: insert("t2", "web")):
        with pytest.raises(IntegrityError):
            bad()
    assert count() == 1
    asyncio.run(_run(url, f"DELETE FROM sessions WHERE id = '{sid}'"))
    assert count() == 0  # session cascade

    sid2 = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            "INSERT INTO sessions (id, user_id, session_hash, expires_at) "
            f"VALUES ('{sid2}', '{uid}', 'h2', now() + interval '1 day')",
        )
    )
    sid = sid2
    insert("t3")
    assert count() == 1
    asyncio.run(_run(url, f"DELETE FROM users WHERE id = '{uid}'"))
    assert count() == 0  # user cascade

    command.downgrade(config, "0079")
    assert "native_push_subscriptions" not in _tables(url)
    command.upgrade(config, "head")
    assert "native_push_subscriptions" in _tables(url)


def test_push_subscription_session_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0080")
    uid, sid = uuid.uuid4(), uuid.uuid4()
    asyncio.run(
        _run(
            url,
            f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', 'm@example.com', 'tok')",
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) "
            f"VALUES ('{uuid.uuid4()}', '{uid}', 'https://push.example/old', 'p', 'a')",
        )
    )
    command.upgrade(config, "0081")
    # rows without a session cannot be bound and are deleted
    assert asyncio.run(_run(url, "SELECT count(*) FROM push_subscriptions")) == ["0"]
    assert "fk_push_subscriptions_session_id_sessions" in _constraints(url)
    asyncio.run(
        _run(
            url,
            "INSERT INTO sessions (id, user_id, session_hash, expires_at) "
            f"VALUES ('{sid}', '{uid}', 'h', now() + interval '1 day')",
        )
    )

    def insert(session: uuid.UUID | None) -> None:
        value = f"'{session}'" if session else "NULL"
        asyncio.run(
            _run(
                url,
                "INSERT INTO push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth)"
                f" VALUES ('{uuid.uuid4()}', '{uid}', {value}, 'https://push.example/n', 'p', 'a')",
            )
        )

    with pytest.raises(IntegrityError):
        insert(None)  # NOT NULL
    with pytest.raises(IntegrityError):
        insert(uuid.uuid4())  # foreign key
    insert(sid)
    asyncio.run(_run(url, f"DELETE FROM sessions WHERE id = '{sid}'"))
    assert asyncio.run(_run(url, "SELECT count(*) FROM push_subscriptions")) == ["0"]  # cascade

    command.downgrade(config, "0080")
    assert "fk_push_subscriptions_session_id_sessions" not in _constraints(url)
    command.upgrade(config, "head")
    assert "fk_push_subscriptions_session_id_sessions" in _constraints(url)
