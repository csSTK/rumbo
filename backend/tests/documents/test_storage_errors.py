import logging
from pathlib import Path

import pytest

from rumbo.documents.router import get_storage
from tests.helpers.storage import FailingStorage

PDF = b"%PDF-1.7\n%secret passport number X1234567\n"
URL = "/api/documents"


async def upload(actor):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        URL,
        data={"kind": "passport", "title": "My passport"},
        files={"file": ("p.pdf", PDF, "application/pdf")},
        headers=actor._headers(),
    )


async def test_failed_write_is_503_storage_unavailable(make_actor, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    r = await upload(a)
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    assert (await a.get(URL)).json() == []


async def test_failed_blob_delete_still_succeeds_after_row_delete(
    make_actor, tmp_path: Path
) -> None:  # type: ignore[no-untyped-def]
    # The row is already gone; the orphan sweep removes the blob, so no 503 for a done delete.
    a = await make_actor("a@example.com")
    doc = (await upload(a)).json()
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    r = await a.delete(f"{URL}/{doc['id']}")
    assert r.status_code == 204, r.text
    assert (await a.get(f"{URL}/{doc['id']}")).status_code == 404


async def test_failed_write_is_logged_without_leaking_to_client(
    make_actor, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    with caplog.at_level(logging.WARNING, logger="rumbo.documents.service"):
        r = await upload(a)
    assert r.status_code == 503
    assert "No space left" not in r.text
    records = [x for x in caplog.records if x.name == "rumbo.documents.service"]
    assert any("document blob write failed" in x.getMessage() for x in records), caplog.text


async def test_failed_delete_is_logged(
    make_actor, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    doc = (await upload(a)).json()
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    with caplog.at_level(logging.WARNING, logger="rumbo.documents.service"):
        r = await a.delete(f"{URL}/{doc['id']}")
    assert r.status_code == 204
    assert "Input/output error" not in r.text
    assert any("document blob delete failed" in x.getMessage() for x in caplog.records), caplog.text


async def test_failed_read_is_503_storage_unavailable(make_actor, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    doc = (await upload(a)).json()
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    r = await a.get(f"{URL}/{doc['id']}/file")
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    assert "Input/output error" not in r.text


async def test_failed_read_is_logged_without_leaking_to_client(
    make_actor, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    doc = (await upload(a)).json()
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    with caplog.at_level(logging.WARNING, logger="rumbo.documents.service"):
        r = await a.get(f"{URL}/{doc['id']}/file")
    assert r.status_code == 503
    assert "Input/output error" not in r.text
    assert any("document blob read failed" in x.getMessage() for x in caplog.records), caplog.text
