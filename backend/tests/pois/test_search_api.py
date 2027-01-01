from dataclasses import replace

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.config import Settings
from rumbo.integrations.geocoding import (
    GeocodedPlace,
    GeocodingError,
    GeocodingNotConfiguredError,
    MapTilerGeocoder,
    get_geocoder,
)
from rumbo.trips.models import Place
from tests.auth.conftest import FakeMailer, sign_in
from tests.integrations.geocoding.recorded import recorded

KEY = "super-secret-maptiler-key"


def _result(ref: str = "maptiler:poi.1", name: str = "Cabo da Roca") -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=-9.5,
        latitude=38.78,
        address="Colares, Portugal",
        country_code="PT",
        timezone="Europe/Lisbon",
        category="natural",
        external_ref=ref,
    )


class FakeGeocoder:
    def __init__(self) -> None:
        self.results: list[GeocodedPlace] = [_result()]
        self.error: Exception | None = None
        self.calls: list[tuple[str, tuple[float, float] | None]] = []
        self.bboxes: list[tuple[float, float, float, float] | None] = []
        self.scopes: list[str | None] = []
        self.langs: list[str | None] = []

    async def search(
        self,
        query: str,
        near: tuple[float, float] | None = None,
        bbox: tuple[float, float, float, float] | None = None,
        scope: str | None = None,
        lang: str | None = None,
    ) -> list[GeocodedPlace]:
        self.langs.append(lang)
        self.calls.append((query, near))
        self.scopes.append(scope)
        self.bboxes.append(bbox)
        if self.error:
            raise self.error
        return self.results


@pytest.fixture
def geocoder(auth_client: AsyncClient) -> FakeGeocoder:
    fake = FakeGeocoder()
    app = auth_client._transport.app  # type: ignore[attr-defined]
    app.dependency_overrides[get_geocoder] = lambda: fake
    return fake


async def _count(db: AsyncSession) -> int:
    return await db.scalar(select(func.count()).select_from(Place)) or 0


async def test_search_requires_sign_in(auth_client: AsyncClient, geocoder: FakeGeocoder) -> None:
    r = await auth_client.get("/api/places/search", params={"q": "cabo"})
    assert r.status_code == 401
    assert geocoder.calls == []


async def test_search_returns_places_and_stores_them(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": "cabo"})
    assert r.status_code == 200
    [item] = r.json()
    assert item["name"] == "Cabo da Roca"
    assert (item["longitude"], item["latitude"]) == (-9.5, 38.78)
    assert (item["country_code"], item["timezone"]) == ("PT", "Europe/Lisbon")
    assert "external_ref" not in item
    place = await db_session.scalar(select(Place))
    assert place is not None and str(place.id) == item["id"]
    assert place.external_ref == "maptiler:poi.1"
    assert place.location == (-9.5, 38.78)


async def test_same_result_is_stored_once_and_reused(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    first = (await auth_client.get("/api/places/search", params={"q": "cabo"})).json()
    second = (await auth_client.get("/api/places/search", params={"q": "roca"})).json()
    assert first[0]["id"] == second[0]["id"]
    assert await _count(db_session) == 1


async def test_cache_is_shared_across_users(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer, "a@example.com")
    a = (await auth_client.get("/api/places/search", params={"q": "cabo"})).json()
    await auth_client.post("/api/auth/logout")
    auth_client.cookies.clear()
    await sign_in(auth_client, mailer, "b@example.com")
    b = (await auth_client.get("/api/places/search", params={"q": "cabo"})).json()
    assert a[0]["id"] == b[0]["id"]
    assert await _count(db_session) == 1


async def test_soft_deleted_cached_place_is_revived(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    first = (await auth_client.get("/api/places/search", params={"q": "cabo"})).json()
    await db_session.execute(update(Place).values(deleted_at=func.now()))
    second = (await auth_client.get("/api/places/search", params={"q": "cabo"})).json()
    assert second[0]["id"] == first[0]["id"]
    place = await db_session.scalar(select(Place))
    assert place is not None and place.deleted_at is None
    assert await _count(db_session) == 1


async def test_near_is_parsed_and_passed(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": "cabo", "near": "-9.1,38.7"})
    assert r.status_code == 200
    assert geocoder.calls == [("cabo", (-9.1, 38.7))]


@pytest.mark.parametrize("near", ["abc", "1", "1,2,3", "200,10", "10,100", "nan,1"])
async def test_invalid_near_is_rejected(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, near: str
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": "cabo", "near": near})
    assert r.status_code == 422
    assert geocoder.calls == []


@pytest.mark.parametrize("q", ["", "x" * 201])
async def test_invalid_query_is_rejected(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, q: str
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": q})
    assert r.status_code == 422


async def test_upstream_failure_returns_502_without_key(
    auth_client: AsyncClient,
    mailer: FakeMailer,
    geocoder: FakeGeocoder,
    caplog: pytest.LogCaptureFixture,
) -> None:
    await sign_in(auth_client, mailer)
    geocoder.error = GeocodingError("Geocoding provider unavailable")
    r = await auth_client.get("/api/places/search", params={"q": "cabo"})
    assert r.status_code == 502
    assert r.json()["code"] == "error"
    assert KEY not in r.text and KEY not in caplog.text


async def test_missing_key_returns_503(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    geocoder.error = GeocodingNotConfiguredError("not configured")
    r = await auth_client.get("/api/places/search", params={"q": "cabo"})
    assert r.status_code == 503


async def test_search_rate_limit_is_per_user_with_retry_after(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, settings: Settings
) -> None:
    await sign_in(auth_client, mailer, "a@example.com")
    for _ in range(settings.place_search_rate_limit):
        assert (
            await auth_client.get("/api/places/search", params={"q": "cabo"})
        ).status_code == 200
    calls = len(geocoder.calls)
    r = await auth_client.get("/api/places/search", params={"q": "cabo"})
    assert r.status_code == 429
    assert r.json()["code"] == "rate_limited"
    assert int(r.headers["Retry-After"]) > 0
    assert len(geocoder.calls) == calls  # MapTiler not reached
    # another user is unaffected
    await auth_client.post("/api/auth/logout")
    auth_client.cookies.clear()
    await sign_in(auth_client, mailer, "b@example.com")
    assert (await auth_client.get("/api/places/search", params={"q": "cabo"})).status_code == 200


def test_maptiler_key_is_a_secret_setting() -> None:
    s = Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="s",  # type: ignore[arg-type]  # noqa: S106
        maptiler_key=KEY,  # type: ignore[arg-type]
    )
    assert KEY not in repr(s) and KEY not in str(s)
    assert s.maptiler_key is not None and s.maptiler_key.get_secret_value() == KEY


async def test_search_without_key_raises_not_configured() -> None:
    settings = Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="s",  # type: ignore[arg-type]  # noqa: S106
        maptiler_key=None,
    )
    with pytest.raises(GeocodingNotConfiguredError):
        await get_geocoder(settings).search("x")


async def test_search_returns_and_stores_bbox(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    bbox = (-9.6, 38.7, -9.4, 38.9)
    geocoder.results = [replace(_result(), bbox=bbox)]
    [item] = (await auth_client.get("/api/places/search", params={"q": "cabo"})).json()
    assert item["bbox"] == list(bbox)
    place = await db_session.scalar(select(Place))
    assert place is not None and place.bbox == bbox


async def test_search_result_without_bbox_returns_null(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    [item] = (await auth_client.get("/api/places/search", params={"q": "cabo"})).json()
    assert item["bbox"] is None


async def test_search_passes_the_anchor_bbox_to_the_geocoder(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get(
        "/api/places/search",
        params={"q": "zoo", "near": "12.57,55.68", "bbox": "12.45,55.6,12.7,55.75"},
    )
    assert r.status_code == 200
    assert geocoder.bboxes == [(12.45, 55.6, 12.7, 55.75)]


async def test_search_ignores_an_oversized_bbox(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get(
        "/api/places/search", params={"q": "zoo", "near": "12.57,55.68", "bbox": "5,47,15,55"}
    )
    assert r.status_code == 200
    assert geocoder.bboxes == [None]
    assert geocoder.calls == [("zoo", (12.57, 55.68))]


async def test_search_without_bbox_sends_none(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    await auth_client.get("/api/places/search", params={"q": "zoo", "near": "12.57,55.68"})
    assert geocoder.bboxes == [None]


@pytest.mark.parametrize("bbox", ["1,2,3", "x,1,2,3", "5,5,1,1", "-200,0,0,1", "nan,0,1,1", ""])
async def test_search_rejects_invalid_bbox(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, bbox: str
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": "zoo", "bbox": bbox})
    assert r.status_code == 422
    assert geocoder.calls == []


async def test_search_with_antimeridian_bbox_searches_without_a_box(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get(
        "/api/places/search", params={"q": "zoo", "bbox": "177.2,-17.1,-179.8,-16.9"}
    )
    assert r.status_code == 200
    assert geocoder.bboxes == [None]


async def test_search_passes_settlement_scope_to_geocoder(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": "lis", "scope": "settlement"})
    assert r.status_code == 200
    assert geocoder.scopes == ["settlement"]


async def test_search_without_scope_passes_none(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": "lis"})
    assert r.status_code == 200
    assert geocoder.scopes == [None]


async def test_search_rejects_unknown_scope(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/places/search", params={"q": "lis", "scope": "hotel"})
    assert r.status_code == 422
    assert geocoder.calls == []


async def test_daily_limit_of_the_geocoder_is_429_with_its_own_code(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    from rumbo.integrations.geocoding import GeocodingDailyLimitError

    await sign_in(auth_client, mailer)
    geocoder.error = GeocodingDailyLimitError("daily cap")
    r = await auth_client.get("/api/places/search", params={"q": "cabo"})
    assert r.status_code == 429
    assert r.json()["code"] == "geocoding_daily_limit"


async def test_search_passes_the_users_language_to_the_geocoder(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    await db_session.execute(update(User).values(locale="de"))
    await db_session.commit()
    await auth_client.get("/api/places/search", params={"q": "munich"})
    assert geocoder.langs == ["de"]


async def test_search_orders_by_importance_and_settlements_first(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    geocoder.results = [
        replace(_result("maptiler:poi.1", "Cafe Lisboa"), importance=0.6),
        replace(_result("maptiler:poi.2", "Lisbon Zoo"), importance=0.8, longitude=-9.2),
        replace(_result("maptiler:m.1", "Lisbon"), importance=0.8, settlement=True, longitude=-9.1),
        replace(_result("maptiler:poi.3", "Unscored"), longitude=-9.3),
    ]
    r = await auth_client.get("/api/places/search", params={"q": "lisbon"})
    assert [p["name"] for p in r.json()] == ["Lisbon", "Lisbon Zoo", "Cafe Lisboa", "Unscored"]


async def test_search_drops_same_name_within_100_m_keeping_the_best(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder
) -> None:
    await sign_in(auth_client, mailer)
    geocoder.results = [
        replace(_result("maptiler:poi.1", "Sagrada Familia"), importance=0.5),
        replace(_result("maptiler:poi.2", "  sagrada  FAMILIA "), importance=0.9, latitude=38.7805),
        replace(_result("maptiler:poi.3", "Sagrada Familia"), latitude=38.80),
        replace(_result("maptiler:poi.4", "Other"), latitude=38.7801),
    ]
    r = await auth_client.get("/api/places/search", params={"q": "sagrada"})
    names = [(p["name"].strip(), p["latitude"]) for p in r.json()]
    assert names == [
        ("sagrada  FAMILIA", 38.7805),
        ("Sagrada Familia", 38.80),
        ("Other", 38.7801),
    ]


@pytest.mark.parametrize(
    ("fixture", "q", "near", "address"),
    [
        ("beijing_wide", "Beijing", None, "Beijing, China"),
        ("beijing_wide_near", "Beijing", "116.4,39.9", "Beijing, China"),
        ("xi_an_wide", "Xi'an", None, "Xi'an, Shaanxi, China"),
        ("xi_an_wide_near", "Xi'an", "108.9,34.3", "Xi'an, Shaanxi, China"),
    ],
)
async def test_stay_search_ranks_the_city_above_same_named_places(
    auth_client: AsyncClient,
    mailer: FakeMailer,
    db_session: AsyncSession,
    fixture: str,
    q: str,
    near: str | None,
    address: str,
) -> None:
    app = auth_client._transport.app  # type: ignore[attr-defined]
    app.dependency_overrides[get_geocoder] = lambda: MapTilerGeocoder(
        KEY, transport=recorded(fixture)
    )
    await sign_in(auth_client, mailer)
    params = {"q": q, "scope": "settlement"} | ({"near": near} if near else {})

    r = await auth_client.get("/api/places/search", params=params)

    assert r.status_code == 200
    first = r.json()[0]
    assert (first["name"], first["address"], first["category"]) == (q, address, "city")
    assert first["bbox"] is not None
    stored = await db_session.scalar(select(Place).where(Place.address == address))
    assert stored is not None
    assert stored.category == "city"


async def test_german_user_sees_the_german_name_of_a_place_an_english_user_stored(
    auth_client: AsyncClient, mailer: FakeMailer, geocoder: FakeGeocoder, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    await db_session.execute(update(User).values(locale="en"))
    await db_session.commit()
    geocoder.results = [_result("maptiler:place.muc", "Munich")]
    [english] = (await auth_client.get("/api/places/search", params={"q": "munich"})).json()
    assert english["name"] == "Munich"

    await db_session.execute(update(User).values(locale="de"))
    await db_session.commit()
    geocoder.results = [_result("maptiler:place.muc", "München")]
    [german] = (await auth_client.get("/api/places/search", params={"q": "munich"})).json()
    assert german["id"] == english["id"]
    assert german["name"] == "München"

    # The English reader still sees the English name, a third language the stored default.
    await db_session.execute(update(User).values(locale="en"))
    await db_session.commit()
    geocoder.results = [_result("maptiler:place.muc", "Munich")]
    [again] = (await auth_client.get("/api/places/search", params={"q": "munich"})).json()
    assert again["name"] == "Munich"
