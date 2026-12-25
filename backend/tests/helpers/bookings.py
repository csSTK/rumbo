"""Booking test helpers: trip invites, attachment upload and the import-review fixtures."""

import io
import json
import struct
import uuid
import zipfile
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.inbox_router import get_background_sessionmaker, get_inbound_storage
from rumbo.bookings.models import Booking, InboundEmail
from rumbo.common.storage import FileStorage
from rumbo.config import get_settings
from rumbo.integrations.geocoding import get_geocoder
from tests.bookings.conftest import Actor, new_booking, new_trip, with_storage


async def invite(owner: Actor, trip: str, email: str, role: str) -> None:
    r = await owner.invite(trip, email, role)
    assert r.status_code == 201, r.text


async def upload(
    actor: Actor, trip: str, booking: str, data: bytes, ctype: str, name: str = "t.bin"
):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/bookings/{booking}/attachment",
        files={"file": (name, data, ctype)},
        headers=actor._headers(),
    )


async def setup(make_actor, storage: FileStorage, max_bytes: int | None = None):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    with_storage(a, storage, max_bytes)
    t = await new_trip(a)
    b = await new_booking(a, t)
    return a, t, b


BASE = "/api/inbox/emails"
NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)


def draft(**extra: Any) -> dict[str, Any]:
    return {
        "type": "accommodation",
        "provider": "Hotel Sol",
        "confirmation_code": "ABC123",
        "starts_at": "2027-05-01T14:00:00+00:00",
        "ends_at": "2027-05-03T10:00:00+00:00",
        "start_location": "Lisboa",
        "price_minor": 24050,
        "currency": "EUR",
        "details": {},
        **extra,
    }


async def make_email(
    db: AsyncSession,
    actor: Actor,
    *,
    status: str = "needs_review",
    drafts: list[dict[str, Any]] | None = None,
    error: str | None = None,
    raw_key: str | None = "a" * 32,
    subject: str = "Your booking",
    received_at: datetime = NOW,
) -> uuid.UUID:
    user = (await db.execute(select(User).where(User.email == actor.email))).scalar_one()
    row = InboundEmail(
        user_id=user.id,
        message_id=f"<{uuid.uuid4()}@x>",
        received_at=received_at,
        subject=subject,
        sender="hotel@example.com",
        raw_object_key=raw_key,
        status=status,
        error=error,
        extracted={
            "is_booking": True,
            "confidence": 0.9,
            "dropped": 0,
            "bookings": drafts if drafts is not None else [draft()],
        },
        extraction_attempts=3 if status == "failed" else 0,
        next_attempt_at=NOW if status == "failed" else None,
    )
    db.add(row)
    await db.flush()
    return row.id


async def bookings_of(db: AsyncSession, trip: str) -> list[Booking]:
    rows = await db.scalars(select(Booking).where(Booking.trip_id == uuid.UUID(trip)))
    return list(rows)


def confirm_url(email_id: object, index: int = 0) -> str:
    return f"{BASE}/{email_id}/drafts/{index}/confirm"


def body(trip: str, **fields: Any) -> dict[str, Any]:
    booking = {"type": "accommodation", "provider": "Hotel Sol", **fields}
    return {"trip_id": trip, "booking": booking}


# --- .pkpass / .ics file builders (in memory, for file_parsers tests) -------------------------


def build_zip(entries: dict[str, bytes], compress: bool = True) -> bytes:
    """A zip archive in memory; entry names are used verbatim (also `../x` and `/abs`)."""
    buffer = io.BytesIO()
    kind = zipfile.ZIP_DEFLATED if compress else zipfile.ZIP_STORED
    with zipfile.ZipFile(buffer, "w", kind) as archive:
        for name, content in entries.items():
            archive.writestr(zipfile.ZipInfo(name), content, compress_type=kind)
    return buffer.getvalue()


def build_pkpass(pass_json: dict[str, Any] | bytes, extra: dict[str, bytes] | None = None) -> bytes:
    body = pass_json if isinstance(pass_json, bytes) else json.dumps(pass_json).encode()
    return build_zip({"pass.json": body, "icon.png": b"\x89PNG", **(extra or {})})


def lie_about_size(archive: bytes, name: str, declared: int, field: str = "size") -> bytes:
    """Rewrite the declared uncompressed size (`field="size"`) or compressed size
    (`field="compress"`) of `name` in the local and central headers."""
    data = bytearray(archive)
    encoded = name.encode()
    shift = 0 if field == "size" else -4
    for signature, offset in ((b"PK\x03\x04", 22 + shift), (b"PK\x01\x02", 24 + shift)):
        start = 0
        while (at := data.find(signature, start)) != -1:
            name_len_at = at + (26 if signature == b"PK\x03\x04" else 28)
            (name_len,) = struct.unpack_from("<H", data, name_len_at)
            header = 30 if signature == b"PK\x03\x04" else 46
            if bytes(data[at + header : at + header + name_len]) == encoded:
                struct.pack_into("<I", data, at + offset, declared)
            start = at + 4
    return bytes(data)


# --- file import builders (PDF and images, in memory) -----------------------------------------

PDF = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"


def image_bytes(
    fmt: str = "JPEG", size: tuple[int, int] = (64, 48), *, gps: bool = False, mode: str = "RGB"
) -> bytes:
    """A small image; with `gps=True` the JPEG/PNG/WEBP carries EXIF with a GPS latitude."""
    from PIL import Image

    img = Image.new(mode, size, "white" if mode != "1" else 1)
    kwargs: dict[str, Any] = {}
    if gps:
        exif = Image.Exif()
        exif[0x010F] = "SecretCameraMaker"
        exif.get_ifd(0x8825)[2] = (38.0, 42.0, 0.0)
        exif.get_ifd(0x8825)[1] = "N"
        kwargs["exif"] = exif
    out = io.BytesIO()
    img.save(out, fmt, **kwargs)
    return out.getvalue()


def mpo_bytes(
    size: tuple[int, int] = (64, 48), second: tuple[int, int] = (32, 24), *, gps: bool = False
) -> bytes:
    """A two-frame multi-picture JPEG (Pillow reports format 'MPO') with different frame sizes."""
    from PIL import Image

    first = Image.new("RGB", size, (200, 30, 30))
    kwargs: dict[str, Any] = {"save_all": True, "append_images": [Image.new("RGB", second, "blue")]}
    if gps:
        exif = Image.Exif()
        exif[0x010F] = "SecretCameraMaker"
        exif.get_ifd(0x8825)[2] = (38.0, 42.0, 0.0)
        exif.get_ifd(0x8825)[1] = "N"
        kwargs["exif"] = exif
    out = io.BytesIO()
    first.save(out, "MPO", **kwargs)
    return out.getvalue()


# --- file import (POST /api/inbox/files) ------------------------------------------------------

FIXTURES = Path(__file__).parent.parent / "bookings" / "fixtures"
FILES_URL = "/api/inbox/files"


class SharedSessionmaker:
    """Stands in for the background sessionmaker: the extraction run after the upload response
    uses the test's own session (the rolled-back transaction), where the uploaded row lives."""

    def __init__(self, db: AsyncSession) -> None:
        self._db = db

    def __call__(self) -> Any:
        db = self._db

        @asynccontextmanager
        async def session() -> AsyncIterator[AsyncSession]:
            yield db

        return session()


def wire_import(
    actor: Actor,
    db: AsyncSession,
    attachments: FileStorage,
    inbound: FileStorage,
    geocoder: Any,
    **settings: Any,
) -> None:
    """Point the actor's app at throwaway storages, a fake geocoder and the test session, and
    override settings fields (e.g. `document_max_bytes=10`)."""
    with_storage(actor, attachments)
    overrides = actor.app.dependency_overrides  # type: ignore[attr-defined]
    if settings:
        limited = overrides[get_settings]().model_copy(update=settings)
        overrides[get_settings] = lambda: limited
    overrides[get_inbound_storage] = lambda: inbound
    overrides[get_background_sessionmaker] = lambda: SharedSessionmaker(db)
    overrides[get_geocoder] = lambda: geocoder


async def upload_file(
    actor: Actor,
    data: bytes,
    name: str = "ticket.pdf",
    ctype: str = "application/octet-stream",
    *,
    trip_id: str | None = None,
):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        FILES_URL,
        files={"file": (name, data, ctype)},
        data={"trip_id": trip_id} if trip_id else None,
        headers=actor._headers(),
    )


def fixture_bytes(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


async def user_of(db: AsyncSession, actor: Actor) -> User:
    return (await db.execute(select(User).where(User.email == actor.email))).scalar_one()
