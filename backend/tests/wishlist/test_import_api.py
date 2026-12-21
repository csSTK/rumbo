"""Wishlist import: preview (parse + geocode, no writes) and commit (all or nothing)."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.integrations.geocoding import GeocodedPlace, GeocodingError
from rumbo.integrations.geocoding import get_geocoder as real_get_geocoder
from rumbo.sync.tables import PLACES_PER_DAY
from rumbo.trips.models import Place, Stay
from rumbo.wishlist import import_service
from rumbo.wishlist.importing import MAX_BYTES
from rumbo.wishlist.models import WishlistItem
from tests.helpers.trips import _trip

FIXTURES = Path(__file__).parent / "fixtures"
BBOX = (-9.3, 38.65, -9.0, 38.8)


def _found(name: str, ref: str, lon: float = -9.2, lat: float = 38.7) -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=lon,
        latitude=lat,
        address=f"{name} street",
        country_code="PT",
        timezone="Europe/Lisbon",
        category="tourism",
        external_ref=ref,
    )


class FakeGeocoder:
    def __init__(self) -> None:
        self.known: dict[str, GeocodedPlace] = {}
        self.calls: list[tuple[str, tuple[float, float] | None, tuple | None]] = []
        self.langs: list[str | None] = []
        self.slow: set[str] = set()
        self.failing: set[str] = set()
        self.running = 0
        self.peak = 0

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        self.calls.append((query, near, bbox))
        self.langs.append(lang)
        self.running += 1
        self.peak = max(self.peak, self.running)
        try:
            if query in self.slow:
                await asyncio.sleep(10)
            else:
                await asyncio.sleep(0)
            if query in self.failing:
                raise GeocodingError("boom")
            found = self.known.get(query)
            return [found] if found else []
        finally:
            self.running -= 1


@pytest.fixture
def geocoder(make_actor) -> FakeGeocoder:  # type: ignore[no-untyped-def]
    return FakeGeocoder()


async def _actor(make_actor, geocoder, email="a@example.com"):  # type: ignore[no-untyped-def]
    actor = await make_actor(email)
    actor.app.dependency_overrides[real_get_geocoder] = lambda: geocoder
    return actor


def _csv(*titles: str) -> bytes:
    return ("Title,Note,URL\n" + "".join(f"{t},,\n" for t in titles)).encode()


async def _preview(actor, trip, data: bytes, name: str = "list.csv"):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/wishlist/import/preview",
        files={"file": (name, data, "application/octet-stream")},
        headers=actor._headers(),
    )


async def _count(db: AsyncSession) -> int:
    return await db.scalar(select(func.count()).select_from(WishlistItem)) or 0


async def _city_trip(actor, db: AsyncSession) -> str:  # type: ignore[no-untyped-def]
    city = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref="osm:city",
        bbox_min_lon=BBOX[0],
        bbox_min_lat=BBOX[1],
        bbox_max_lon=BBOX[2],
        bbox_max_lat=BBOX[3],
    )
    db.add(city)
    await db.commit()
    return await _trip(
        actor, travel_style="city_trip", destination_place_id=str(city.id), title="Lisbon"
    )


async def _cached(db: AsyncSession, name: str, lon: float, lat: float) -> Place:
    place = Place(
        name=name,
        location=(lon, lat),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db.add(place)
    await db.commit()
    return place


# --- preview ---------------------------------------------------------------------------------


async def test_preview_matches_titles_with_city_bbox(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _city_trip(a, db_session)
    geocoder.known["Belem Tower"] = _found("Belem Tower", "osm:belem")
    r = await _preview(a, trip, _csv("Belem Tower", "Nowhere"))
    assert r.status_code == 200, r.text
    first, second = r.json()["rows"]
    assert (first["index"], first["name"], first["status"]) == (0, "Belem Tower", "matched")
    assert first["candidate"]["name"] == "Belem Tower"
    assert first["candidate"]["place_id"] is not None
    assert first["candidate"]["address"] == "Belem Tower street"
    assert (second["status"], second["candidate"]) == ("unmatched", None)
    assert {c[0] for c in geocoder.calls} == {"Belem Tower", "Nowhere"}
    assert all(c[2] == BBOX and c[1] == (-9.14, 38.72) for c in geocoder.calls)
    cached = await db_session.scalar(select(Place).where(Place.external_ref == "osm:belem"))
    assert cached is not None and str(cached.id) == first["candidate"]["place_id"]


async def test_preview_passes_the_users_language_to_the_geocoder(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _city_trip(a, db_session)
    await db_session.execute(update(User).values(locale="de"))
    await db_session.commit()
    r = await _preview(a, trip, _csv("Belem Tower", "Se de Lisboa"))
    assert r.status_code == 200, r.text
    assert geocoder.langs == ["de", "de"]


async def test_preview_biases_other_styles_to_the_destination_point(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    city = await _cached(db_session, "Lisboa", -9.14, 38.72)
    trip = await _trip(a, destination_place_id=str(city.id))
    await _preview(a, trip, _csv("Anywhere"))
    assert geocoder.calls == [("Anywhere", (-9.14, 38.72), None)]


async def test_preview_without_destination_searches_unbiased(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    await _preview(a, trip, _csv("Anywhere"))
    assert geocoder.calls == [("Anywhere", None, None)]


async def test_preview_marks_failed_lookups_unmatched(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    geocoder.failing.add("Broken")
    geocoder.known["Fine"] = _found("Fine", "osm:fine")
    r = await _preview(a, trip, _csv("Broken", "Fine"))
    assert [x["status"] for x in r.json()["rows"]] == ["unmatched", "matched"]


async def test_preview_marks_slow_lookups_unmatched_after_the_deadline(
    make_actor, geocoder, db_session, monkeypatch
) -> None:  # type: ignore[no-untyped-def]
    monkeypatch.setattr(import_service, "GEOCODE_DEADLINE_SECONDS", 0.2)
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    geocoder.slow.add("Slow")
    geocoder.known["Quick"] = _found("Quick", "osm:quick")
    r = await _preview(a, trip, _csv("Slow", "Quick"))
    assert r.status_code == 200
    assert [x["status"] for x in r.json()["rows"]] == ["unmatched", "matched"]


async def test_preview_limits_geocoder_concurrency(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    await _preview(a, trip, _csv(*[f"Place {i}" for i in range(20)]))
    assert len(geocoder.calls) == 20
    assert geocoder.peak <= import_service.GEOCODE_CONCURRENCY


async def test_preview_keeps_kml_coordinates_without_geocoding(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    places_before = await db_session.scalar(select(func.count()).select_from(Place))
    r = await _preview(a, trip, (FIXTURES / "nested.kml").read_bytes(), "saved.kml")
    assert r.status_code == 200, r.text
    rows = r.json()["rows"]
    miradouro = rows[0]
    assert miradouro["name"] == "Miradouro da Senhora do Monte"
    assert miradouro["status"] == "matched"
    assert miradouro["candidate"]["place_id"] is None
    assert (miradouro["candidate"]["longitude"], miradouro["candidate"]["latitude"]) == (
        -9.1327,
        38.7189,
    )
    assert "Great" in (miradouro["note"] or "")
    assert not any(c[0] == miradouro["name"] for c in geocoder.calls)
    assert await db_session.scalar(select(func.count()).select_from(Place)) == places_before


async def test_preview_flags_duplicates(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    belem = await _cached(db_session, "Belem Tower", -9.2160, 38.6916)
    assert (
        await a.post(f"/api/trips/{trip}/wishlist", {"place_id": str(belem.id)})
    ).status_code == 201
    geocoder.known["Belem Tower"] = GeocodedPlace(
        name="Belem Tower",
        longitude=-9.2160,
        latitude=38.6916,
        address=None,
        country_code="PT",
        timezone="Europe/Lisbon",
        category=None,
        external_ref=belem.external_ref or "",
    )
    r = await _preview(a, trip, _csv("Belem Tower"))
    assert r.json()["rows"][0]["status"] == "duplicate"
    assert r.json()["rows"][0]["candidate"]["place_id"] == str(belem.id)
    # Coordinates about 20 m away count as the same place, 200 m away do not.
    kml = (
        '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'
        "<Placemark><name>Near</name><Point><coordinates>-9.2160,38.69178</coordinates></Point>"
        "</Placemark>"
        "<Placemark><name>Far</name><Point><coordinates>-9.2160,38.6934</coordinates></Point>"
        "</Placemark></Document></kml>"
    )
    r = await _preview(a, trip, kml.encode(), "x.kml")
    assert [x["status"] for x in r.json()["rows"]] == ["duplicate", "matched"]


async def test_preview_writes_no_wishlist_items(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    geocoder.known["A"] = _found("A", "osm:a")
    assert (await _preview(a, trip, _csv("A"))).status_code == 200
    assert (
        await _preview(a, trip, (FIXTURES / "nested.kml").read_bytes(), "s.kml")
    ).status_code == 200
    assert await _count(db_session) == 0


async def test_preview_ignores_soft_deleted_items_for_duplicates(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    belem = await _cached(db_session, "Belem Tower", -9.2160, 38.6916)
    item = (await a.post(f"/api/trips/{trip}/wishlist", {"place_id": str(belem.id)})).json()
    assert (await a.delete(f"/api/trips/{trip}/wishlist/{item['id']}")).status_code == 204
    kml = (
        '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><name>Belem</name>'
        "<Point><coordinates>-9.2160,38.6916</coordinates></Point></Placemark></kml>"
    )
    r = await _preview(a, trip, kml.encode(), "x.kml")
    assert r.json()["rows"][0]["status"] == "matched"


# --- preview: access, limits, bad files ------------------------------------------------------


@pytest.mark.parametrize("path", ["import/preview", "import"])
async def test_requires_session(make_actor, geocoder, path) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    a.client.cookies.clear()
    r = await a.client.post(f"/api/trips/{trip}/wishlist/{path}", json={"items": []})
    assert r.status_code == 401


async def test_rejects_access_to_foreign_trip(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await _actor(make_actor, geocoder, "owner@example.com")
    trip = await _trip(owner)
    other = await _actor(make_actor, geocoder, "other@example.com")
    assert (await _preview(other, trip, _csv("A"))).status_code == 404
    place = await _cached(db_session, "X", 1.0, 2.0)
    r = await other.post(
        f"/api/trips/{trip}/wishlist/import", {"items": [{"place_id": str(place.id)}]}
    )
    assert r.status_code == 404
    assert geocoder.calls == []
    assert await _count(db_session) == 0


async def test_viewer_cannot_preview_or_commit(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await _actor(make_actor, geocoder, "owner@example.com")
    trip = await _trip(owner)
    viewer = await _actor(make_actor, geocoder, "viewer@example.com")
    assert (await owner.invite(trip, "viewer@example.com", "viewer")).status_code == 201
    assert (await _preview(viewer, trip, _csv("A"))).status_code == 403
    place = await _cached(db_session, "X", 1.0, 2.0)
    r = await viewer.post(
        f"/api/trips/{trip}/wishlist/import", {"items": [{"place_id": str(place.id)}]}
    )
    assert r.status_code == 403
    assert geocoder.calls == []
    assert await _count(db_session) == 0


async def test_editor_can_preview_and_commit(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await _actor(make_actor, geocoder, "owner@example.com")
    trip = await _trip(owner)
    editor = await _actor(make_actor, geocoder, "editor@example.com")
    assert (await owner.invite(trip, "editor@example.com", "editor")).status_code == 201
    assert (await _preview(editor, trip, _csv("A"))).status_code == 200
    r = await editor.post(
        f"/api/trips/{trip}/wishlist/import",
        {"items": [{"name": "Spot", "latitude": 1.0, "longitude": 2.0}]},
    )
    assert r.status_code == 201, r.text


async def test_preview_rejects_a_declared_oversize_body(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _preview(a, trip, b"Title\n" + b"a" * (MAX_BYTES + 200_000))
    assert r.status_code == 413
    assert r.json()["code"] == "wishlist_import_too_large"
    assert geocoder.calls == []


async def test_preview_rejects_a_streamed_oversize_body(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    boundary = "xBOUNDARYx"
    head = f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\n\r\n'

    async def body() -> AsyncIterator[bytes]:
        yield head.encode()
        for _ in range((MAX_BYTES + 200_000) // 65_536 + 1):
            yield b"a" * 65_536  # no Content-Length is sent for a generator body
        yield f"\r\n--{boundary}--\r\n".encode()

    r = await a.client.post(
        f"/api/trips/{trip}/wishlist/import/preview",
        content=body(),
        headers={**a._headers(), "content-type": f"multipart/form-data; boundary={boundary}"},
    )
    assert r.status_code == 413
    assert r.json()["code"] == "wishlist_import_too_large"


async def test_preview_rejects_a_file_just_over_the_parser_limit(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _preview(a, trip, b"Title\n" + b"a" * MAX_BYTES)
    assert r.status_code == 413
    assert r.json()["code"] == "wishlist_import_too_large"


async def test_preview_rejects_non_multipart_bodies(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await a.post(f"/api/trips/{trip}/wishlist/import/preview", {"x": 1})
    assert r.status_code == 422
    r = await a.client.post(
        f"/api/trips/{trip}/wishlist/import/preview",
        files={"other": ("a.csv", _csv("A"), "text/csv")},
        headers=a._headers(),
    )
    assert r.status_code == 422


async def test_preview_rejects_malformed_kml(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _preview(a, trip, b"<kml><Placemark>", "x.kml")
    assert (r.status_code, r.json()["code"]) == (400, "wishlist_import_malformed")


async def test_preview_rejects_entity_expansion_kml(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    bomb = (
        b'<?xml version="1.0"?><!DOCTYPE kml [<!ENTITY a "aaaaaaaaaa">'
        b'<!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>'
        b"<kml><Placemark><name>&b;</name></Placemark></kml>"
    )
    r = await _preview(a, trip, bomb, "x.kml")
    assert (r.status_code, r.json()["code"]) == (400, "wishlist_import_malformed")


async def test_preview_rejects_too_many_rows(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _preview(a, trip, _csv(*[f"P{i}" for i in range(301)]))
    assert (r.status_code, r.json()["code"]) == (400, "wishlist_import_too_many_rows")
    assert geocoder.calls == []


async def test_preview_rejects_unsupported_and_empty_files(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _preview(a, trip, b"hello", "notes.txt")
    assert (r.status_code, r.json()["code"]) == (400, "wishlist_import_unsupported_format")
    r = await _preview(a, trip, b"Title,Note\n", "x.csv")
    assert (r.status_code, r.json()["code"]) == (400, "wishlist_import_empty")


async def test_preview_is_rate_limited_per_user(make_actor, geocoder) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    for _ in range(10):
        assert (await _preview(a, trip, _csv("A"))).status_code == 200
    r = await _preview(a, trip, _csv("A"))
    assert (r.status_code, r.json()["code"]) == (429, "rate_limited")
    assert "retry-after" in r.headers
    other = await _actor(make_actor, geocoder, "b@example.com")
    assert (await _preview(other, await _trip(other), _csv("A"))).status_code == 200


# --- commit ----------------------------------------------------------------------------------


async def _commit(actor, trip, items):  # type: ignore[no-untyped-def]
    return await actor.post(f"/api/trips/{trip}/wishlist/import", {"items": items})


async def test_commit_saves_the_given_items_in_order(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    existing = await _cached(db_session, "Existing", 1.0, 1.0)
    assert (
        await a.post(f"/api/trips/{trip}/wishlist", {"place_id": str(existing.id)})
    ).status_code == 201
    shared = await _cached(db_session, "Shared", -9.2, 38.7)
    r = await _commit(
        a,
        trip,
        [
            {"name": "  Spot A  ", "latitude": 38.72, "longitude": -9.13, "note": " good "},
            {"place_id": str(shared.id), "note": "from search"},
            {"name": "Spot B", "latitude": 47.0, "longitude": 8.5},
        ],
    )
    assert r.status_code == 201, r.text
    out = r.json()
    assert [(i["place"]["name"], i["position"]) for i in out] == [
        ("Spot A", 1),
        ("Shared", 2),
        ("Spot B", 3),
    ]
    assert [i["note"] for i in out] == ["good", "from search", None]
    listed = (await a.get(f"/api/trips/{trip}/wishlist")).json()
    assert [i["place"]["name"] for i in listed] == ["Existing", "Spot A", "Shared", "Spot B"]
    assert listed[1]["place"]["country_code"] == "PT"
    created = await db_session.scalar(select(Place).where(Place.name == "Spot A"))
    assert created is not None and created.external_ref is None
    assert created.location == (-9.13, 38.72)
    assert created.timezone == "Europe/Lisbon"
    assert str(listed[1]["added_by_user_id"]) != "None"


async def test_commit_places_stay_usable_by_the_trip(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _commit(a, trip, [{"name": "Spot", "latitude": 1.0, "longitude": 2.0}])
    place_id = r.json()[0]["place_id"]
    again = await a.post(f"/api/trips/{trip}/wishlist", {"place_id": place_id})
    assert again.status_code == 201


@pytest.mark.parametrize(
    "bad",
    [
        {"name": "X", "latitude": 91, "longitude": 0},
        {"name": "X", "latitude": 0, "longitude": 181},
        {"name": "X", "latitude": 0},
        {"latitude": 0, "longitude": 0},
        {"name": "", "latitude": 0, "longitude": 0},
        {"place_id": str(uuid.uuid4()), "name": "X", "latitude": 0, "longitude": 0},
        {"name": "X", "latitude": 0, "longitude": 0, "extra": 1},
        {},
    ],
)
async def test_commit_rejects_invalid_items_and_saves_nothing(
    make_actor, geocoder, db_session, bad
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    good = {"name": "Good", "latitude": 1.0, "longitude": 2.0}
    r = await _commit(a, trip, [good, bad])
    assert r.status_code == 422
    assert await _count(db_session) == 0
    assert await db_session.scalar(select(Place).where(Place.name == "Good")) is None


async def test_commit_rejects_non_finite_coordinates(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await a.client.post(
        f"/api/trips/{trip}/wishlist/import",
        content=b'{"items": [{"name": "X", "latitude": NaN, "longitude": 0}]}',
        headers={**a._headers(), "content-type": "application/json"},
    )
    assert r.status_code == 422
    assert await _count(db_session) == 0


async def test_commit_rejects_a_foreign_private_place_and_saves_nothing(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    owner = await _actor(make_actor, geocoder, "owner@example.com")
    trip = await _trip(owner)
    victim = await make_actor("victim@example.com")
    victim_trip = await _trip(victim)
    made = await _commit(victim, victim_trip, [{"name": "Secret", "latitude": 1, "longitude": 2}])
    secret_id = made.json()[0]["place_id"]
    r = await _commit(
        owner,
        trip,
        [
            {"name": "Good", "latitude": 1.0, "longitude": 2.0},
            {"place_id": secret_id},
        ],
    )
    assert r.status_code == 422
    assert await db_session.scalar(select(Place).where(Place.name == "Good")) is None
    assert (await owner.get(f"/api/trips/{trip}/wishlist")).json() == []


async def test_commit_rejects_an_unknown_place_id(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _commit(a, trip, [{"place_id": str(uuid.uuid4())}])
    assert r.status_code == 422
    assert await _count(db_session) == 0


async def test_commit_limits_the_item_count(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    item = {"name": "X", "latitude": 1.0, "longitude": 2.0}
    assert (await _commit(a, trip, [])).status_code == 422
    assert (await _commit(a, trip, [item] * 301)).status_code == 422
    assert await _count(db_session) == 0


async def test_commit_accepts_300_items(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    shared = await _cached(db_session, "Shared", 1.0, 1.0)
    items = [{"name": f"P{i}", "latitude": 1.0, "longitude": i / 10} for i in range(100)]
    items += [{"place_id": str(shared.id)}] * 200
    r = await _commit(a, trip, items)
    assert r.status_code == 201, r.text
    assert [i["position"] for i in r.json()] == list(range(300))


async def test_commit_charges_the_daily_place_quota(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    quota = a.app.state.place_quota
    for _ in range(PLACES_PER_DAY - 1):
        assert quota.allow(str(await _user_id(db_session, a.email)))
    item = {"name": "X", "latitude": 1.0, "longitude": 2.0}
    shared = await _cached(db_session, "Shared", 1.0, 1.0)
    r = await _commit(a, trip, [{"place_id": str(shared.id)}, item, item])
    assert (r.status_code, r.json()["code"]) == (429, "place_quota")
    assert await _count(db_session) == 0
    assert await db_session.scalar(select(Place).where(Place.name == "X")) is None


async def test_a_commit_that_fails_after_the_quota_check_gives_the_units_back(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    uid = str(await _user_id(db_session, a.email))
    quota = a.app.state.place_quota
    before = quota.remaining(uid)
    item = {"name": "X", "latitude": 1.0, "longitude": 2.0}
    missing = {"place_id": str(uuid.uuid4())}
    r = await _commit(a, trip, [item, item, missing])
    assert r.status_code >= 400 and r.status_code != 429, r.text
    assert quota.remaining(uid) == before
    assert await db_session.scalar(select(Place).where(Place.name == "X")) is None


def _kml(count: int) -> bytes:
    marks = "".join(
        f"<Placemark><name>K{i}</name><Point><coordinates>{i / 100},1.0,0</coordinates></Point>"
        "</Placemark>"
        for i in range(count)
    )
    return (
        '<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2">'
        f"<Document>{marks}</Document></kml>"
    ).encode()


async def test_preview_reports_the_remaining_place_quota(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _preview(a, trip, _kml(300), "s.kml")
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body["rows"]) == 300
    assert body["place_quota_remaining"] == PLACES_PER_DAY
    quota = a.app.state.place_quota
    uid = str(await _user_id(db_session, a.email))
    for _ in range(PLACES_PER_DAY - 5):
        assert quota.allow(uid)
    r = await _preview(a, trip, _kml(3), "s.kml")
    assert r.json()["place_quota_remaining"] == 5


async def test_a_preselection_within_the_quota_commits_and_the_rest_is_refused_uncharged(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    rows = (await _preview(a, trip, _kml(300), "s.kml")).json()["rows"]
    items = [
        {"name": r["candidate"]["name"], "latitude": 1.0, "longitude": r["candidate"]["longitude"]}
        for r in rows
    ]
    refused = await _commit(a, trip, items)
    assert (refused.status_code, refused.json()["code"]) == (429, "place_quota")
    assert await _count(db_session) == 0
    # The refusal charged nothing: the quota still takes exactly PLACES_PER_DAY places.
    ok = await _commit(a, trip, items[:PLACES_PER_DAY])
    assert ok.status_code == 201, ok.text
    assert await _count(db_session) == PLACES_PER_DAY
    r = await _preview(a, trip, _kml(1), "s.kml")
    assert r.json()["place_quota_remaining"] == 0


async def test_preview_skips_a_destination_box_wider_than_the_explore_cap(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    wide = Place(
        name="Portugal",
        location=(-8.0, 39.5),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref="osm:wide",
        bbox_min_lon=-9.5,
        bbox_min_lat=37.0,
        bbox_max_lon=-6.2,
        bbox_max_lat=42.1,
    )
    db_session.add(wide)
    await db_session.commit()
    trip = await _trip(a, travel_style="city_trip", destination_place_id=str(wide.id))
    await _preview(a, trip, _csv("Anywhere"))
    assert geocoder.calls == [("Anywhere", (-8.0, 39.5), None)]


async def _user_id(db: AsyncSession, email: str) -> uuid.UUID:
    return await db.scalar(select(User.id).where(User.email == email))  # type: ignore[return-value]


# --- far / unsure flags ------------------------------------------------------------------------


async def test_preview_flags_a_csv_match_far_from_a_city_trip(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _city_trip(a, db_session)
    geocoder.known["Torre"] = _found("Torre", "osm:far", lon=-9.14, lat=44.1)
    geocoder.known["Belem"] = _found("Belem", "osm:near", lon=-9.2, lat=38.7)
    far, near = (await _preview(a, trip, _csv("Torre", "Belem"))).json()["rows"]
    assert far["status"] == "matched" and far["flag"] == "far"
    assert 550 < far["distance_km"] < 650
    assert near["flag"] is None and near["distance_km"] == 0


async def test_preview_far_threshold_is_300_km_for_other_styles(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    city = await _cached(db_session, "Lisboa", -9.14, 38.72)
    trip = await _trip(a, destination_place_id=str(city.id))
    geocoder.known["Mid"] = _found("Mid", "osm:mid", lon=-9.14, lat=40.72)  # about 222 km
    geocoder.known["Far"] = _found("Far", "osm:far2", lon=-9.14, lat=44.1)
    mid, far = (await _preview(a, trip, _csv("Mid", "Far"))).json()["rows"]
    assert mid["flag"] is None and 200 < mid["distance_km"] < 250
    assert far["flag"] == "far"


async def test_preview_match_inside_a_stay_box_is_not_far(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _city_trip(a, db_session)
    porto = Place(
        name="Porto",
        location=(-8.61, 41.15),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref="osm:porto",
        bbox_min_lon=-8.8,
        bbox_min_lat=41.0,
        bbox_max_lon=-8.4,
        bbox_max_lat=41.3,
    )
    db_session.add(porto)
    await db_session.flush()
    db_session.add(Stay(trip_id=uuid.UUID(trip), place_id=porto.id, position=1, nights=2))
    await db_session.commit()
    # Inside the box but more than 50 km from the Porto point.
    geocoder.known["Edge"] = _found("Edge", "osm:edge", lon=-8.78, lat=41.28)
    (row,) = (await _preview(a, trip, _csv("Edge"))).json()["rows"]
    assert row["flag"] is None and row["distance_km"] == 0


async def test_preview_kml_rows_get_the_same_far_check(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _city_trip(a, db_session)
    kml = (
        b'<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>'
        b"<Placemark><name>Here</name><Point><coordinates>-9.15,38.71,0</coordinates></Point>"
        b"</Placemark><Placemark><name>Away</name><Point><coordinates>-9.14,44.1,0</coordinates>"
        b"</Point></Placemark></Document></kml>"
    )
    here, away = (await _preview(a, trip, kml, "s.kml")).json()["rows"]
    assert here["flag"] is None and away["flag"] == "far"
    assert away["distance_km"] > 500


async def test_preview_flags_a_match_whose_name_lacks_the_title_as_unsure(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _city_trip(a, db_session)
    geocoder.known["Cafe Central"] = _found("Pastelaria Belem", "osm:other")
    geocoder.known["belem"] = _found("Torre de Belém", "osm:belem2")
    odd, ok = (await _preview(a, trip, _csv("Cafe Central", "belem"))).json()["rows"]
    assert odd["flag"] == "unsure"
    assert ok["flag"] is None


async def test_preview_without_a_trip_area_has_no_distance(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    geocoder.known["Anywhere"] = _found("Anywhere", "osm:any")
    (row,) = (await _preview(a, trip, _csv("Anywhere"))).json()["rows"]
    assert row["flag"] is None and row["distance_km"] is None


async def test_preview_unmatched_rows_carry_no_flag(make_actor, geocoder, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _city_trip(a, db_session)
    (row,) = (await _preview(a, trip, _csv("Nowhere"))).json()["rows"]
    assert row["flag"] is None and row["distance_km"] is None


async def test_preview_reviving_moved_origin_place_reroutes_origin_legs(  # type: ignore[no-untyped-def]
    make_actor, geocoder, db_session
) -> None:
    from datetime import UTC, datetime

    from tests.trips.test_origin_legs import _live, _setup

    a, t, _d, _place, _stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    a.app.dependency_overrides[real_get_geocoder] = lambda: geocoder
    old_ids = {leg.id for leg in await _live(db_session, t) if leg.origin_end}
    home.deleted_at = datetime.now(UTC)
    await db_session.commit()
    geocoder.known["Home"] = _found("Home", home.external_ref, lon=-8.0, lat=39.0)
    router.calls.clear()

    r = await _preview(a, t, _csv("Home"))
    assert r.status_code == 200, r.text

    db_session.expire_all()
    live = [leg for leg in await _live(db_session, t) if leg.origin_end]
    assert sorted(leg.origin_end for leg in live) == ["end", "start"]
    assert not old_ids & {leg.id for leg in live}
    assert len(router.calls) == 2
    assert all((-8.0, 39.0) in (c[0], c[1]) for c in router.calls)


async def test_commit_cleans_name_and_note_of_bidi_and_invisible_characters(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _commit(
        a,
        trip,
        [
            {
                "name": "Caf\u202eé\u200b Sol\nbar\u200d",
                "latitude": 38.72,
                "longitude": -9.13,
                "note": "line1\u202e\n\u200bline2",
            }
        ],
    )
    assert r.status_code == 201, r.text
    out = r.json()[0]
    assert out["place"]["name"] == "Café Sol bar\u200d"
    assert out["note"] == "line1\nline2"
    name = (await db_session.execute(select(Place.name).where(Place.name.like("Caf%")))).scalar()
    assert name == "Café Sol bar\u200d"


async def test_commit_rejects_a_name_that_is_empty_after_cleaning(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    r = await _commit(a, trip, [{"name": "\u202e\u200b", "latitude": 1.0, "longitude": 2.0}])
    assert r.status_code == 422


async def test_commit_counts_the_name_length_after_cleaning(
    make_actor, geocoder, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await _actor(make_actor, geocoder)
    trip = await _trip(a)
    name = "a\u200b" * 200
    r = await _commit(a, trip, [{"name": name, "latitude": 1.0, "longitude": 2.0}])
    assert r.status_code == 201, r.text
    assert r.json()[0]["place"]["name"] == "a" * 200
