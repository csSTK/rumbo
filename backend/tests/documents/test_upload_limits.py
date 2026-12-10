"""Per-user upload rate limit and storage quota (rumbo-d9v.2), document side."""

from rumbo.config import Settings
from tests.documents.test_api import PDF, URL, upload

QUOTA_BYTES = 1500


def _quota(settings: Settings, nbytes: int = QUOTA_BYTES) -> None:
    settings.user_storage_quota_mb = nbytes / (1024 * 1024)


async def test_document_upload_is_rate_limited_per_user(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    settings.upload_rate_limit = 3
    a = await make_actor("a@example.com")
    codes = [(await upload(a)).status_code for _ in range(4)]
    assert codes == [201, 201, 201, 429]
    b = await make_actor("b@example.com")  # own bucket
    assert (await upload(b)).status_code == 201


async def test_upload_over_quota_is_413_with_code_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, settings: Settings
) -> None:
    _quota(settings)
    a = await make_actor("a@example.com")
    assert (await upload(a, content=PDF + b"0" * 800)).status_code == 201
    r = await upload(a, content=PDF + b"0" * 800)
    assert r.status_code == 413
    assert r.json()["code"] == "storage_quota_exceeded"
    assert len((await a.get(URL)).json()) == 1


async def test_quota_is_per_user(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    _quota(settings)
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    assert (await upload(a, content=PDF + b"0" * 800)).status_code == 201
    assert (await upload(a, content=PDF + b"0" * 800)).status_code == 413
    assert (await upload(b, content=PDF + b"0" * 800)).status_code == 201


async def test_deleting_a_document_frees_quota(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    _quota(settings)
    a = await make_actor("a@example.com")
    first = (await upload(a, content=PDF + b"0" * 800)).json()
    assert (await upload(a, content=PDF + b"0" * 800)).status_code == 413
    assert (await a.delete(f"{URL}/{first['id']}")).status_code == 204
    assert (await upload(a, content=PDF + b"0" * 800)).status_code == 201


async def test_default_quota_is_one_gib(settings: Settings) -> None:
    assert Settings().user_storage_quota_mb == 1024
    assert Settings().upload_rate_limit == 30


async def test_oversized_non_file_part_is_422_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, settings: Settings
) -> None:
    # Starlette caps every non-file multipart part at 1 MiB, however high the file limit is.
    settings.document_max_bytes = 3 * 1024 * 1024
    a = await make_actor("a@example.com")
    r = await upload(a, title="t" * (1024 * 1024 + 1))
    assert r.status_code == 422
    assert r.json() == {"code": "validation_error", "message": "Invalid multipart form"}
    assert (await a.get(URL)).json() == []
    assert not [p for p in settings.storage_dir.rglob("*") if p.is_file()]


async def test_non_file_part_up_to_one_mib_reaches_field_validation(  # type: ignore[no-untyped-def]
    make_actor, settings: Settings
) -> None:
    settings.document_max_bytes = 3 * 1024 * 1024
    a = await make_actor("a@example.com")
    r = await upload(a, title="t" * 1024)  # under the part cap, over the 200 char title limit
    assert r.status_code == 422
    assert "string_too_long" in r.json()["message"]
