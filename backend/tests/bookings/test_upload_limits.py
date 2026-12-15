"""The 1 MiB multipart part cap and the published upload body of the attachment route."""

from typing import Any

from rumbo.bookings.router import _UPLOAD_BODY
from rumbo.common.storage import FileStorage
from tests.bookings.conftest import PDF, stored_files
from tests.helpers.bookings import setup

PART_CAP = 1024 * 1024
PATH = "/api/trips/{trip_id}/bookings/{booking_id}/attachment"


async def _post(actor, trip, booking, **kwargs: Any):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/bookings/{booking}/attachment",
        headers=actor._headers(),
        **kwargs,
    )


async def test_oversized_non_file_part_is_422_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    # Starlette caps every non-file multipart part at 1 MiB, however high the file limit is.
    a, t, b = await setup(make_actor, storage, max_bytes=3 * 1024 * 1024)
    r = await _post(
        a,
        t,
        b["id"],
        data={"note": "x" * (PART_CAP + 1)},
        files={"file": ("t.pdf", PDF, "application/pdf")},
    )
    assert r.status_code == 422
    assert r.json() == {"code": "validation_error", "message": "Invalid multipart form"}
    got = (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).json()
    assert got["has_attachment"] is False and got["version"] == 1
    assert stored_files(storage) == []


async def test_non_file_part_up_to_one_mib_is_ignored(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage, max_bytes=3 * 1024 * 1024)
    r = await _post(
        a,
        t,
        b["id"],
        data={"note": "x" * 1024},
        files={"file": ("t.pdf", PDF, "application/pdf")},
    )
    assert r.status_code == 200, r.text
    assert r.json()["has_attachment"] is True


async def test_published_body_is_the_one_on_the_route(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, _, _ = await setup(make_actor, storage)
    spec = a.app.openapi()
    assert spec["paths"][PATH]["post"]["requestBody"] == _UPLOAD_BODY["requestBody"]


async def test_published_fields_are_the_fields_the_route_validates(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    a, t, b = await setup(make_actor, storage)
    schema = a.app.openapi()["paths"][PATH]["post"]["requestBody"]["content"][
        "multipart/form-data"
    ]["schema"]
    assert schema["required"]

    def parts(skip: str | None = None) -> dict[str, Any]:
        # `_pad` keeps the body multipart when every published field is skipped.
        published = {
            name: ("t.pdf", PDF, "application/pdf")
            if prop.get("format") == "binary"
            else (None, "x")
            for name, prop in schema["properties"].items()
            if name != skip
        }
        return {**published, "_pad": (None, "x")}

    # A body built from exactly the published fields is accepted ...
    assert (await _post(a, t, b["id"], files=parts())).status_code != 422
    # ... and the route demands every field it publishes as required.
    for name in schema["required"]:
        r = await _post(a, t, b["id"], files=parts(skip=name))
        assert r.status_code == 422
        assert r.json()["message"] == f"{name}: field required"
