"""Booking travellers (rumbo-vig.1): who a booking is for. Empty list = everyone."""

import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy import select, text
from sqlalchemy.engine import make_url

from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from tests.bookings.conftest import new_booking, new_id, new_trip
from tests.helpers.bookings import BASE, body, confirm_url, invite, make_email
from tests.helpers.migrations import BACKEND_DIR, _run, _tables


async def _uid(db, email: str) -> str:  # type: ignore[no-untyped-def]
    return str(await db.scalar(select(User.id).where(User.email == email)))


async def _group(make_actor, db):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    await make_actor("x@example.com")
    t = await new_trip(a)
    await invite(a, t, "b@example.com", "editor")
    return a, b, t, {"a": await _uid(db, "a@example.com"), "b": await _uid(db, "b@example.com")}


async def test_new_booking_defaults_to_everyone(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _group(make_actor, db_session)
    b = await new_booking(a, t)
    assert b["traveller_ids"] == []


async def test_create_with_travellers_roundtrips(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    b = await new_booking(a, t, traveller_ids=[uid["b"], uid["a"], uid["b"]])
    assert sorted(b["traveller_ids"]) == sorted([uid["a"], uid["b"]])
    got = (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).json()
    assert got == b
    assert (await a.get(f"/api/trips/{t}/bookings")).json() == [b]


async def test_patch_sets_and_clears_travellers_and_bumps_version(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    b = await new_booking(a, t)
    url = f"/api/trips/{t}/bookings/{b['id']}"
    r = await a.patch(url, {"traveller_ids": [uid["b"]]})
    assert r.status_code == 200, r.text
    assert r.json()["traveller_ids"] == [uid["b"]] and r.json()["version"] == b["version"] + 1
    r = await a.patch(url, {"traveller_ids": []})
    assert r.json()["traveller_ids"] == [] and r.json()["version"] == b["version"] + 2
    r = await a.patch(url, {"provider": "X"})
    assert r.status_code == 200 and r.json()["traveller_ids"] == []


async def test_patch_without_travellers_keeps_them(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    b = await new_booking(a, t, traveller_ids=[uid["b"]])
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"provider": "X"})
    assert r.json()["traveller_ids"] == [uid["b"]]


async def test_non_member_traveller_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    stranger = await _uid(db_session, "x@example.com")
    r = await a.post(f"/api/trips/{t}/bookings", {"type": "train", "traveller_ids": [stranger]})
    assert r.status_code == 422, r.text
    r = await a.post(
        f"/api/trips/{t}/bookings", {"type": "train", "traveller_ids": [uid["a"], new_id()]}
    )
    assert r.status_code == 422
    b = await new_booking(a, t, traveller_ids=[uid["a"]])
    url = f"/api/trips/{t}/bookings/{b['id']}"
    assert (await a.patch(url, {"traveller_ids": [stranger]})).status_code == 422
    assert (await a.get(url)).json()["traveller_ids"] == [uid["a"]]
    assert (await a.patch(url, {"traveller_ids": None})).status_code == 422


async def test_member_removal_drops_traveller_rows_and_bumps_version(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    both = await new_booking(a, t, traveller_ids=[uid["a"], uid["b"]])
    only_b = await new_booking(a, t, traveller_ids=[uid["b"]])
    only_a = await new_booking(a, t, traveller_ids=[uid["a"]])
    r = await a.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    now = {x["id"]: x for x in (await a.get(f"/api/trips/{t}/bookings")).json()}
    assert now[both["id"]]["traveller_ids"] == [uid["a"]]
    assert now[both["id"]]["version"] == both["version"] + 1
    assert now[only_b["id"]]["traveller_ids"] == []
    assert now[only_b["id"]]["version"] == only_b["version"] + 1
    assert now[only_a["id"]]["version"] == only_a["version"]


async def test_removal_also_cleans_soft_deleted_bookings(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    b = await new_booking(a, t, traveller_ids=[uid["b"]])
    assert (await a.delete(f"/api/trips/{t}/bookings/{b['id']}")).status_code == 204
    assert (await a.delete(f"/api/trips/{t}/members/{uid['b']}")).status_code == 204
    left = await db_session.scalar(
        text("SELECT count(*) FROM booking_travellers WHERE user_id = :u"), {"u": uid["b"]}
    )
    assert left == 0


async def test_import_defaults_travellers_to_the_importing_user(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    eid = await make_email(db_session, a)
    r = await a.post(confirm_url(eid), body(t))
    assert r.status_code == 201, r.text
    assert r.json()["traveller_ids"] == [uid["a"]]


async def test_import_keeps_explicit_travellers(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    e1 = await make_email(db_session, a)
    r = await a.post(confirm_url(e1), body(t, traveller_ids=[uid["b"]]))
    assert r.status_code == 201 and r.json()["traveller_ids"] == [uid["b"]]
    e2 = await make_email(db_session, a)
    r = await a.post(confirm_url(e2), body(t, traveller_ids=[]))
    assert r.status_code == 201 and r.json()["traveller_ids"] == []
    e3 = await make_email(db_session, a)
    stranger = await _uid(db_session, "x@example.com")
    r = await a.post(confirm_url(e3), body(t, traveller_ids=[stranger]))
    assert r.status_code == 422
    assert BASE  # inbox base used by helpers


async def test_booking_orm_exposes_traveller_ids(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _group(make_actor, db_session)
    b = await new_booking(a, t, traveller_ids=[uid["b"]])
    row = await db_session.get(Booking, uuid.UUID(b["id"]))
    assert row is not None
    await db_session.refresh(row)
    assert [str(x) for x in row.traveller_ids] == [uid["b"]]


def test_travellers_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "booking_travellers" in _tables(url)
    command.downgrade(config, "0031")
    assert "booking_travellers" not in _tables(url)
    assert "bookings" in _tables(url)
    command.upgrade(config, "head")
    assert "booking_travellers" in _tables(url)
