"""Image decodes of file imports share one bound with journal photos (rumbo-11y.228)."""

import asyncio
import threading
import time
from collections.abc import Callable
from typing import Any

import pytest

from rumbo.auth.models import User
from rumbo.bookings import extraction
from rumbo.bookings.extraction import extract_file
from rumbo.common.storage import FileStorage
from rumbo.config import Settings
from rumbo.journal import photos
from tests.bookings.test_file_extraction import (
    NOW,
    _cleanup_trips,  # noqa: F401  (autouse: deletes the committed fake:* places)
    answer,
    env,  # noqa: F401
    geo,  # noqa: F401
    hotel,
    llm,  # noqa: F401
    put_file,
    user,  # noqa: F401
)
from tests.helpers.bookings import image_bytes
from tests.helpers.llm import DraftClient


class _Gauge:
    """Counts decodes in flight at the thread boundary."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.running = 0
        self.peak = 0
        self.kinds: list[str] = []

    def enter(self, kind: str, hold: Callable[[], object] = lambda: time.sleep(0.05)) -> None:
        with self.lock:
            self.running += 1
            self.peak = max(self.peak, self.running)
            self.kinds.append(kind)
        hold()
        with self.lock:
            self.running -= 1


async def test_concurrent_image_imports_decode_one_at_a_time(
    monkeypatch: pytest.MonkeyPatch,
    env: Settings,  # noqa: F811
    maker: Any,
    storage: FileStorage,
    user: User,  # noqa: F811
    llm: DraftClient,  # noqa: F811
    geo: Any,  # noqa: F811
) -> None:
    settings = env.model_copy(update={"image_concurrency": 1})
    gauge = _Gauge()
    real = extraction.prepare_image

    def counted(data: bytes) -> Any:
        gauge.enter("import")
        return real(data)

    monkeypatch.setattr(extraction, "prepare_image", counted)
    m = 4
    llm.script = [answer(hotel()) for _ in range(m)]
    ids = [
        await put_file(maker, storage, user, image_bytes("PNG", (64, 48)), "s.png")
        for _ in range(m)
    ]
    results = await asyncio.gather(
        *(extract_file(maker, storage, settings, geo, rid, NOW) for rid in ids)
    )
    assert results == ["needs_review"] * m
    assert gauge.peak == 1


async def test_journal_photo_and_import_decode_do_not_overlap(
    monkeypatch: pytest.MonkeyPatch,
    env: Settings,  # noqa: F811
    maker: Any,
    storage: FileStorage,
    user: User,  # noqa: F811
    llm: DraftClient,  # noqa: F811
    geo: Any,  # noqa: F811
) -> None:
    settings = env.model_copy(update={"image_concurrency": 1})
    gauge = _Gauge()
    real = extraction.prepare_image

    import_entered = threading.Event()

    def counted(data: bytes) -> Any:
        import_entered.set()
        gauge.enter("import")
        return real(data)

    def photo(data: bytes, declared: str) -> object:
        # Holds its slot until the import decode starts (bounded wait, so it cannot hang): without
        # a shared bound the two overlap here for certain.
        gauge.enter("photo", lambda: import_entered.wait(0.5))
        return object()

    monkeypatch.setattr(extraction, "prepare_image", counted)
    monkeypatch.setattr(photos, "process_image", photo)
    llm.script = [answer(hotel())]
    rid = await put_file(maker, storage, user, image_bytes("PNG", (64, 48)), "s.png")
    await asyncio.gather(
        photos.process_image_bounded(b"x", "image/jpeg", 1),
        extract_file(maker, storage, settings, geo, rid, NOW),
    )
    assert sorted(gauge.kinds) == ["import", "photo"]
    assert gauge.peak == 1
