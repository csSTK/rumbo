import uuid
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.bookings.router import get_storage
from rumbo.common.crypto import get_cipher
from rumbo.common.storage import FileStorage
from rumbo.config import Settings, get_settings
from rumbo.trips.models import Place, Trip
from tests.ai_settings.conftest import fake_factory
from tests.auth.conftest import mailer, settings
from tests.bookings.extraction_helpers import ADDRESS, FakeGeocoder, give_key
from tests.helpers.llm import DraftClient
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
async def maker(database_url: str) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    """Real committing sessions (the db_session fixture rolls back). Users created with an
    `inb-` email are deleted at the end; their inbound_emails go with them (cascade)."""
    engine = create_async_engine(database_url, poolclass=NullPool)
    sm = async_sessionmaker(engine, expire_on_commit=False)
    try:
        yield sm
    finally:
        async with sm() as s:
            await s.execute(delete(User).where(User.email.like("inb-%@example.com")))
            await s.commit()
        await engine.dispose()


async def make_inbox_user(sm: async_sessionmaker[AsyncSession]) -> User:
    async with sm() as s:
        user = User(email=f"inb-{uuid.uuid4().hex[:10]}@example.com")
        s.add(user)
        await s.commit()
        return user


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


async def new_shared_place(db: AsyncSession) -> str:
    """A shared-cache place (provider `external_ref`), usable by any trip."""
    place = Place(
        name="Sintra",
        location=(-9.4, 38.8),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref="osm:sintra",
    )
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


# --- extraction fixtures (helpers in extraction_helpers.py) ---


@pytest.fixture
def geo() -> FakeGeocoder:
    return FakeGeocoder()


@pytest.fixture
def llm(monkeypatch: pytest.MonkeyPatch) -> DraftClient:
    client = DraftClient()
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", lambda provider, **kw: client)
    return client


@pytest.fixture
def env(
    monkeypatch: pytest.MonkeyPatch,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    geo: FakeGeocoder,
    llm: DraftClient,
) -> Settings:
    settings = Settings(IMAP_ADDRESS=ADDRESS, IMAP_MAX_BYTES=100_000)  # type: ignore[call-arg]
    monkeypatch.setattr("rumbo.jobs.booking_extraction.get_settings", lambda: settings)
    monkeypatch.setattr("rumbo.jobs.booking_extraction.get_sessionmaker", lambda: maker)
    monkeypatch.setattr("rumbo.jobs.booking_extraction.get_storage", lambda s: storage)
    monkeypatch.setattr("rumbo.jobs.booking_extraction.get_geocoder", lambda s: geo)
    return settings


@pytest.fixture
async def user(maker: async_sessionmaker[AsyncSession], llm: DraftClient) -> User:
    u = await make_inbox_user(maker)
    await give_key(maker, u)
    return u


@pytest.fixture
async def cleanup_trips(maker: async_sessionmaker[AsyncSession]) -> Any:
    yield
    async with maker() as s:
        await s.execute(delete(Trip).where(Trip.title == "T"))
        await s.execute(delete(Place).where(Place.external_ref.like("fake:%")))  # committed cache
        await s.commit()
