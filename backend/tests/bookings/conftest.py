import uuid
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.storage import FileStorage, get_storage
from rumbo.trips.models import Place
from tests.auth.conftest import mailer, settings
from tests.trips.conftest import Actor, make_actor

# Re-exported so pytest finds the shared fixtures here.
__all__ = ["Actor", "mailer", "make_actor", "settings"]

PDF = b"%PDF-1.4\n" + b"x" * 100
PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 100
JPEG = b"\xff\xd8\xff\xe0" + b"x" * 100


@pytest.fixture(autouse=True)
def default_storage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Routes that are not given an explicit storage use a throwaway directory."""
    monkeypatch.setattr(
        "rumbo.common.storage.get_settings", lambda: SimpleNamespace(data_dir=tmp_path / "default")
    )
    get_storage.cache_clear()
    yield
    get_storage.cache_clear()


@pytest.fixture
def storage(tmp_path: Path) -> FileStorage:
    return FileStorage(tmp_path / "attachments")


def with_storage(actor: Actor, storage: FileStorage) -> None:
    actor.app.dependency_overrides[get_storage] = lambda: storage  # type: ignore[attr-defined]


async def new_trip(actor: Actor) -> str:
    r = await actor.post("/api/trips", {"title": "Portugal", "travel_style": "road_trip"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def new_place(db: AsyncSession) -> str:
    place = Place(name="Lisboa", location=(-9.1, 38.7), country_code="PT", timezone="Europe/Lisbon")
    db.add(place)
    await db.flush()
    return str(place.id)


async def new_stop(actor: Actor, db: AsyncSession, trip: str) -> str:
    place = await new_place(db)
    day = (await actor.post(f"/api/trips/{trip}/days", {})).json()["id"]
    r = await actor.post(f"/api/trips/{trip}/days/{day}/stops", {"place_id": place})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def new_booking(actor: Actor, trip: str, **extra: object) -> dict:  # type: ignore[type-arg]
    r = await actor.post(f"/api/trips/{trip}/bookings", {"type": "train", **extra})
    assert r.status_code == 201, r.text
    return r.json()


def new_id() -> str:
    return str(uuid.uuid4())
