import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError

from rumbo.integrations.routing import get_router
from tests.auth.test_migration import _run
from tests.sync.test_sync_api import pull, push, trip_change
from tests.trips.test_api import _create
from tests.trips.test_legs import FakeRouter
from tests.trips.test_migration import BACKEND_DIR
from tests.trips.test_sharing import _share


async def test_create_and_patch_accept_city_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await _create(a, travel_style="city_trip")
    assert trip["travel_style"] == "city_trip"
    r = await a.patch(f"/api/trips/{trip['id']}", {"travel_style": "backpacking"})
    assert r.status_code == 200 and r.json()["travel_style"] == "backpacking"
    r = await a.patch(f"/api/trips/{trip['id']}", {"travel_style": "city_trip"})
    assert r.status_code == 200 and r.json()["travel_style"] == "city_trip"
    assert (
        await a.patch(f"/api/trips/{trip['id']}", {"travel_style": "cruise"})
    ).status_code == 422
    assert (await a.post("/api/trips", {"title": "x", "travel_style": "cruise"})).status_code == 422


async def test_sync_push_and_pull_carry_city_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = str(uuid.uuid4())
    r = await push(a, trip_change(tid, travel_style="city_trip"))
    assert r.status_code == 200, r.text
    assert [t["travel_style"] for t in (await pull(a))["trips"]] == ["city_trip"]


async def test_copy_carries_city_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    trip = await _create(
        owner, travel_style="city_trip", start_date="2027-05-01", end_date="2027-05-02"
    )
    token = await _share(owner, trip["id"])
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    assert r.json()["travel_style"] == "city_trip"
    shared = await copier.client.get(f"/api/shared/{token}")
    assert shared.json()["trip"]["travel_style"] == "city_trip"


def test_migration_widens_constraint_and_downgrade_guards_rows(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    insert = (
        "INSERT INTO trips (id, title, travel_style) VALUES (gen_random_uuid(), 'T', 'city_trip')"
    )

    command.upgrade(config, "head")
    asyncio.run(_run(url, insert))

    # Downgrade refuses while city_trip rows exist, instead of failing obscurely.
    with pytest.raises(Exception, match="city_trip"):
        command.downgrade(config, "0021")

    asyncio.run(_run(url, "DELETE FROM trips"))
    command.downgrade(config, "0021")
    with pytest.raises(DBAPIError):
        asyncio.run(_run(url, insert))
    command.upgrade(config, "head")
    asyncio.run(_run(url, insert))
