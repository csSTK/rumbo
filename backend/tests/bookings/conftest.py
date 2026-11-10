import uuid
from collections.abc import Iterator
from pathlib import Path

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.router import get_storage
from rumbo.common.crypto import get_cipher
from rumbo.common.storage import FileStorage
from rumbo.config import get_settings
from rumbo.trips.models import Place
from tests.ai_settings.conftest import fake_factory
from tests.auth.conftest import mailer, settings
from tests.trips.conftest import Actor, make_actor

# Re-exported so pytest finds the shared fixtures here.
__all__ = ["Actor", "fake_factory", "mailer", "make_actor", "settings"]

PDF = b"%PDF-1.4\n" + b"x" * 100
PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 100
JPEG = b"\xff\xd8\xff\xe0" + b"x" * 100


@pytest.fixture(autouse=True)
def _fresh_cipher(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[None]:
    """Attachments are encrypted with the master key; pin it and a throwaway storage dir."""
    monkeypatch.setenv("RUMBO_SECRET_KEY", "test-secret")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://x:x@localhost/x")
    monkeypatch.setenv("RUMBO_STORAGE_DIR", str(tmp_path / "env-storage"))
    get_settings.cache_clear()
    get_cipher.cache_clear()
    yield
    get_cipher.cache_clear()
    get_settings.cache_clear()


@pytest.fixture
def storage(tmp_path: Path) -> FileStorage:
    return FileStorage(tmp_path / "attachments")


def stored_files(storage: FileStorage) -> list[Path]:
    return [p for p in storage._root.rglob("*") if p.is_file()]  # noqa: SLF001


def with_storage(actor: Actor, storage: FileStorage, max_bytes: int | None = None) -> None:
    actor.app.dependency_overrides[get_storage] = lambda: storage  # type: ignore[attr-defined]
    if max_bytes is not None:
        base = actor.app.dependency_overrides[get_settings]()  # type: ignore[attr-defined]
        limited = base.model_copy(update={"document_max_bytes": max_bytes})
        actor.app.dependency_overrides[get_settings] = lambda: limited  # type: ignore[attr-defined]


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
