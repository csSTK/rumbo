"""The 1 MiB multipart part cap and the published upload body of the import preview route."""

import uuid
from typing import Any

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.wishlist.models import WishlistItem
from rumbo.wishlist.router import _UPLOAD_BODY
from tests.helpers.trips import _trip
from tests.wishlist.test_import_api import FakeGeocoder, _actor, _csv

PART_CAP = 1024 * 1024
PATH = "/api/trips/{trip_id}/wishlist/import/preview"


async def _user_id(db: AsyncSession, email: str) -> uuid.UUID:
    return await db.scalar(select(User.id).where(User.email == email))  # type: ignore[return-value]


@pytest.fixture
def geocoder() -> FakeGeocoder:
    return FakeGeocoder()


async def _post(actor, trip, **kwargs: Any):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/wishlist/import/preview", headers=actor._headers(), **kwargs
    )


async def test_oversized_non_file_part_is_422_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    before = a.app.state.place_quota.remaining(str(await _user_id(db_session, a.email)))
    r = await _post(
        a,
        trip,
        data={"note": "x" * (PART_CAP + 1)},
        files={"file": ("list.csv", _csv("Belem Tower"), "text/csv")},
    )
    assert r.status_code == 422
    assert r.json() == {"code": "validation_error", "message": "Invalid multipart form"}
    assert await db_session.scalar(select(func.count()).select_from(WishlistItem)) == 0
    assert geocoder.calls == []
    assert a.app.state.place_quota.remaining(str(await _user_id(db_session, a.email))) == before


async def test_non_file_part_up_to_one_mib_is_ignored(  # type: ignore[no-untyped-def]
    make_actor, geocoder: FakeGeocoder
) -> None:
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _post(
        a,
        trip,
        data={"note": "x" * 1024},
        files={"file": ("list.csv", _csv("Belem Tower"), "text/csv")},
    )
    assert r.status_code == 200, r.text


async def test_published_body_is_the_one_on_the_route(make_actor, geocoder: FakeGeocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    spec = a.app.openapi()
    assert spec["paths"][PATH]["post"]["requestBody"] == _UPLOAD_BODY["requestBody"]


async def test_published_fields_are_the_fields_the_route_validates(  # type: ignore[no-untyped-def]
    make_actor, geocoder: FakeGeocoder
) -> None:
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    schema = a.app.openapi()["paths"][PATH]["post"]["requestBody"]["content"][
        "multipart/form-data"
    ]["schema"]
    assert schema["required"]

    def parts(skip: str | None = None) -> dict[str, Any]:
        # `_pad` keeps the body multipart when every published field is skipped.
        published = {
            name: ("list.csv", _csv("Belem Tower"), "text/csv")
            if prop.get("format") == "binary"
            else (None, "x")
            for name, prop in schema["properties"].items()
            if name != skip
        }
        return {**published, "_pad": (None, "x")}

    # A body built from exactly the published fields is accepted ...
    assert (await _post(a, trip, files=parts())).status_code != 422
    # ... and the route demands every field it publishes as required.
    for name in schema["required"]:
        r = await _post(a, trip, files=parts(skip=name))
        assert r.status_code == 422
        assert r.json()["message"] == f"{name}: field required"
