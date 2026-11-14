import io
import os
from collections.abc import Iterator
from pathlib import Path

import pytest
from PIL import Image

from rumbo.common.crypto import get_cipher
from rumbo.common.storage import FileStorage
from rumbo.config import get_settings
from rumbo.journal.router import get_storage
from tests.auth.conftest import mailer, settings
from tests.trips.conftest import Actor, make_actor

__all__ = ["Actor", "mailer", "make_actor", "settings"]


@pytest.fixture(autouse=True)
def _fresh_cipher(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[None]:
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
    return FileStorage(tmp_path / "photos")


def stored_files(storage: FileStorage) -> list[Path]:
    return [p for p in storage._root.rglob("*") if p.is_file()]  # noqa: SLF001


def make_image(
    fmt: str = "JPEG",
    size: tuple[int, int] = (800, 600),
    exif: Image.Exif | None = None,
    *,
    noisy: bool = False,
) -> bytes:
    img = Image.new("RGB", size, (200, 30, 30))
    if noisy:
        img = Image.frombytes("RGB", size, os.urandom(size[0] * size[1] * 3))
    buf = io.BytesIO()
    kwargs: dict[str, object] = {}
    if exif is not None:
        kwargs["exif"] = exif
    img.save(buf, fmt, **kwargs)
    return buf.getvalue()


def gps_exif(
    taken: str | None = "2026:05:01 10:30:00", orientation: int | None = None
) -> Image.Exif:
    exif = Image.Exif()
    exif[0x010F] = "SecretCam"  # Make
    gps = exif.get_ifd(0x8825)
    gps[1] = "N"
    gps[2] = (38.0, 42.0, 30.0)
    gps[3] = "W"
    gps[4] = (9.0, 8.0, 0.0)
    if taken:
        exif.get_ifd(0x8769)[0x9003] = taken
    if orientation:
        exif[0x0112] = orientation
    return exif


async def setup(make_actor, storage: FileStorage, max_bytes: int | None = None):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_storage] = lambda: storage
    if max_bytes is not None:
        base = a.app.dependency_overrides[get_settings]()
        limited = base.model_copy(update={"photo_max_bytes": max_bytes})
        a.app.dependency_overrides[get_settings] = lambda: limited
    trip = (await a.post("/api/trips", {"title": "Portugal", "travel_style": "road_trip"})).json()[
        "id"
    ]
    day = (await a.post(f"/api/trips/{trip}/days", {})).json()["id"]
    return a, trip, day


async def upload(actor: Actor, trip: str, day: str, data: bytes, ctype: str = "image/jpeg"):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/days/{day}/photos",
        files={"file": ("x.bin", data, ctype)},
        headers=actor._headers(),
    )


async def member(make_actor, storage: FileStorage, email: str):  # type: ignore[no-untyped-def]
    """Another signed-in user whose app serves from the same test storage."""
    actor = await make_actor(email)
    actor.app.dependency_overrides[get_storage] = lambda: storage
    return actor
