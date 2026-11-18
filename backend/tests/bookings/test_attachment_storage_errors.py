import logging
from pathlib import Path

import pytest

from rumbo.common.storage import FileStorage
from tests.bookings.conftest import with_storage
from tests.helpers.bookings import setup, upload
from tests.helpers.storage import FailingStorage

PDF = b"%PDF-1.7\n%booking attachment\n"
NEW = b"%PDF-1.7\n%replacement\n"


async def test_failed_write_is_503_storage_unavailable(
    make_actor, storage: FileStorage, tmp_path: Path
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    with_storage(a, FailingStorage(tmp_path))
    r = await upload(a, t, b["id"], PDF, "application/pdf")
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    got = (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).json()
    assert got["has_attachment"] is False and got["version"] == 1


async def test_failed_write_is_logged_without_leaking_to_client(
    make_actor, storage: FileStorage, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    with_storage(a, FailingStorage(tmp_path))
    with caplog.at_level(logging.WARNING, logger="rumbo.bookings.service"):
        r = await upload(a, t, b["id"], PDF, "application/pdf")
    assert r.status_code == 503
    assert "No space left" not in r.text
    assert any("attachment blob write failed" in x.getMessage() for x in caplog.records), (
        caplog.text
    )


async def test_failed_replace_keeps_previous_attachment(
    make_actor, storage: FileStorage, tmp_path: Path
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], PDF, "application/pdf")).status_code == 200
    with_storage(a, FailingStorage(tmp_path))
    r = await upload(a, t, b["id"], NEW, "application/pdf")
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    with_storage(a, storage)
    d = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert d.status_code == 200 and d.content == PDF


async def test_failed_read_is_503_storage_unavailable(
    make_actor, storage: FileStorage, tmp_path: Path
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], PDF, "application/pdf")).status_code == 200
    with_storage(a, FailingStorage(tmp_path))
    r = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    assert "Input/output error" not in r.text


async def test_failed_read_is_logged_without_leaking_to_client(
    make_actor, storage: FileStorage, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], PDF, "application/pdf")).status_code == 200
    with_storage(a, FailingStorage(tmp_path))
    with caplog.at_level(logging.WARNING, logger="rumbo.bookings.service"):
        r = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert r.status_code == 503
    assert "Input/output error" not in r.text
    assert any("attachment blob read failed" in x.getMessage() for x in caplog.records), caplog.text
