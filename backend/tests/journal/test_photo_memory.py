"""Bounded memory of photo processing (rumbo-d9v.7)."""

import asyncio
import io
import threading
import time

import pytest
from PIL import Image

from rumbo.common.storage import FileStorage
from rumbo.journal import photos
from tests.journal.conftest import make_image, setup, upload


def test_pixel_cap_is_25_megapixels() -> None:
    assert photos.MAX_PIXELS == 25_000_000


async def test_photo_over_25_megapixels_is_413_and_exactly_25_is_accepted(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    a, t, d = await setup(make_actor, storage)
    assert (await upload(a, t, d, make_image("PNG", (5001, 5000)), "image/png")).status_code == 413
    ok = await upload(a, t, d, make_image("JPEG", (5000, 5000)))
    assert ok.status_code == 201, ok.text
    assert (ok.json()["width"], ok.json()["height"]) == (2560, 2560)


def test_jpeg_is_decoded_at_reduced_size_when_it_will_be_shrunk_anyway(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from PIL import ImageOps

    decoded: list[tuple[int, int]] = []
    original = ImageOps.exif_transpose

    def spy(image, **kwargs):  # type: ignore[no-untyped-def]
        decoded.append(image.size)  # the size the decoder produced
        return original(image, **kwargs)

    monkeypatch.setattr(ImageOps, "exif_transpose", spy)
    done = photos.process_image(make_image("JPEG", (6000, 4000)), "image/jpeg")
    assert (done.width, done.height) == (2560, 1707)
    assert decoded == [(3000, 2000)]  # half size via JPEG draft mode, not 6000x4000


def test_png_is_decoded_at_full_size(monkeypatch: pytest.MonkeyPatch) -> None:
    from PIL import ImageOps

    decoded: list[tuple[int, int]] = []
    original = ImageOps.exif_transpose
    monkeypatch.setattr(
        ImageOps,
        "exif_transpose",
        lambda image, **kw: (decoded.append(image.size), original(image, **kw))[1],
    )
    photos.process_image(make_image("PNG", (3000, 2000)), "image/png")
    assert decoded == [(3000, 2000)]


def test_jpeg_draft_keeps_the_metadata_and_orientation_handling() -> None:
    from tests.journal.conftest import gps_exif

    done = photos.process_image(
        make_image("JPEG", (6000, 4000), gps_exif("2026:05:01 10:30:00", orientation=6)),
        "image/jpeg",
    )
    assert (done.width, done.height) == (1707, 2560)  # rotated, then shrunk
    assert done.taken_at is not None and done.taken_at.hour == 10


def test_small_jpeg_is_not_reduced() -> None:
    done = photos.process_image(make_image("JPEG", (800, 600)), "image/jpeg")
    assert (done.width, done.height) == (800, 600)


async def test_at_most_the_configured_number_of_images_are_processed_at_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    lock = threading.Lock()
    running = 0
    peak = 0

    def slow(data: bytes, declared_type: str) -> object:
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.05)
        with lock:
            running -= 1
        return object()

    monkeypatch.setattr(photos, "process_image", slow)
    await asyncio.gather(*(photos.process_image_bounded(b"x", "image/jpeg", 2) for _ in range(8)))
    assert peak == 2


async def test_waiting_for_a_slot_does_not_block_the_event_loop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(photos, "process_image", lambda data, declared: time.sleep(0.1))
    ticks = 0

    async def ticker() -> None:
        nonlocal ticks
        while True:
            await asyncio.sleep(0.01)
            ticks += 1

    task = asyncio.create_task(ticker())
    await asyncio.gather(*(photos.process_image_bounded(b"x", "image/jpeg", 1) for _ in range(3)))
    task.cancel()
    assert ticks >= 10


def test_image_concurrency_setting_defaults_to_two() -> None:
    from rumbo.config import Settings

    assert Settings(database_url="postgresql+asyncpg://x:x@localhost/x").image_concurrency == 2


def test_generated_image_helper_really_is_a_jpeg() -> None:
    assert Image.open(io.BytesIO(make_image("JPEG", (10, 10)))).format == "JPEG"
