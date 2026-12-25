import pytest
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.config import get_settings
from rumbo.integrations.geocoding import (
    GeocodedPlace,
    GeocodingError,
    GeocodingNotConfiguredError,
    get_accommodation_search,
    get_geocoder,
)
from rumbo.integrations.pois import PoiError, PoiRateLimitedError, get_poi_source
from rumbo.integrations.pois.overpass import LodgingResult
from rumbo.trips.models import Place
from tests.auth.conftest import FakeMailer, sign_in

URL = "/api/places/accommodation"
NEAR = "10.2,56.17"


def _g(ref: str, name: str, category: str | None, lon: float = 10.2, lat: float = 56.17):  # type: ignore[no-untyped-def]
    return GeocodedPlace(
        name=name,
        longitude=lon,
        latitude=lat,
        address="Aarhus",
        country_code="DK",
        timezone="Europe/Copenhagen",
        category=category,
        external_ref=ref,
    )


class FakePhoton:
    def __init__(self) -> None:
        self.results = [_g("osm:node/1", "Hotel Aarhus", "hotel")]
        self.error: Exception | None = None
        self.calls: list[tuple] = []

    async def search(self, query, near=None, *, lang="en", limit=10):  # type: ignore[no-untyped-def]
        self.calls.append((query, near, lang))
        if self.error:
            raise self.error
        return self.results


class FakeOverpass:
    def __init__(self) -> None:
        self.results = [LodgingResult("way/2", "Hostel Aarhus", 10.21, 56.17, "hostel", "DK")]
        self.error: Exception | None = None
        self.calls: list[tuple] = []

    async def search_lodging_by_name(self, name, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        self.calls.append((name, point, radius_m))
        if self.error:
            raise self.error
        return self.results


class FakeGeocoder:
    def __init__(self) -> None:
        self.results = [_g("maptiler:addr.1", "Tagensvej 135", "address")]
        self.error: Exception | None = None
        self.calls: list[tuple] = []
        self.langs: list[str | None] = []

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        self.calls.append((query, near, bbox, scope))
        self.langs.append(lang)
        if self.error:
            raise self.error
        return self.results


@pytest.fixture
def fakes(auth_client: AsyncClient):  # type: ignore[no-untyped-def]
    class Fakes:
        photon: FakePhoton | None = FakePhoton()
        overpass = FakeOverpass()
        geocoder = FakeGeocoder()

    f = Fakes()
    app = auth_client._transport.app  # type: ignore[attr-defined]
    app.dependency_overrides[get_accommodation_search] = lambda: f.photon
    app.dependency_overrides[get_poi_source] = lambda: f.overpass
    app.dependency_overrides[get_geocoder] = lambda: f.geocoder
    return f


@pytest.fixture
async def signed(auth_client: AsyncClient, mailer: FakeMailer, fakes) -> AsyncClient:  # type: ignore[no-untyped-def]
    await sign_in(auth_client, mailer)
    return auth_client


async def test_requires_sign_in(auth_client: AsyncClient, fakes) -> None:  # type: ignore[no-untyped-def]
    r = await auth_client.get(URL, params={"q": "hotel", "near": NEAR})
    assert r.status_code == 401


async def test_near_is_required(signed: AsyncClient) -> None:
    assert (await signed.get(URL, params={"q": "hotel"})).status_code == 422
    assert (await signed.get(URL, params={"q": "hotel", "near": "999,1"})).status_code == 422
    assert (
        await signed.get(URL, params={"q": "hotel", "near": NEAR, "bbox": "1,2"})
    ).status_code == 422


async def test_uses_photon_when_configured_and_merges_addresses(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    r = await signed.get(URL, params={"q": "Tagensvej", "near": NEAR})
    assert r.status_code == 200, r.text
    assert [(i["name"], i["kind"]) for i in r.json()] == [
        ("Hotel Aarhus", "hotel"),
        ("Tagensvej 135", "address"),
    ]
    assert fakes.photon.calls and fakes.overpass.calls == []
    assert "external_ref" not in r.json()[0]


async def test_address_lookup_gets_the_users_language(signed, fakes, db_session) -> None:  # type: ignore[no-untyped-def]
    await db_session.execute(update(User).values(locale="de"))
    await db_session.commit()
    fakes.photon = None  # the geocoder path alone must carry the language too
    r = await signed.get(URL, params={"q": "Tagensvej", "near": NEAR})
    assert r.status_code == 200, r.text
    assert fakes.geocoder.langs == ["de"]


async def test_falls_back_to_overpass_without_photon(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon = None
    r = await signed.get(URL, params={"q": "hostel", "near": NEAR})
    assert r.status_code == 200
    assert [(i["name"], i["kind"]) for i in r.json()][0] == ("Hostel Aarhus", "hostel")
    assert fakes.overpass.calls == [("hostel", (10.2, 56.17), 10_000)]


async def test_bbox_limits_lodging_and_is_passed_to_geocoder(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon.results = [
        _g("osm:node/1", "In", "hotel", 10.2, 56.17),
        _g("osm:node/9", "Out", "hotel", 12.0, 55.0),
    ]
    r = await signed.get(URL, params={"q": "h", "near": NEAR, "bbox": "10,56,10.5,56.3"})
    assert [i["name"] for i in r.json()][0] == "In"
    assert "Out" not in [i["name"] for i in r.json()]
    assert fakes.geocoder.calls[0][2] == (10.0, 56.0, 10.5, 56.3)


async def test_dedupes_by_external_ref_lodging_first(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.geocoder.results = [
        _g("maptiler:addr.1", "Some street", "address"),
        _g("osm:node/1", "Hotel Aarhus (geocoder)", "hotel"),
    ]
    r = await signed.get(URL, params={"q": "h", "near": NEAR})
    assert [i["name"] for i in r.json()] == ["Hotel Aarhus", "Some street"]


async def test_caps_results_at_ten(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.geocoder.results = [_g(f"maptiler:{n}", f"Street {n}", "address") for n in range(20)]
    r = await signed.get(URL, params={"q": "h", "near": NEAR})
    assert len(r.json()) == 10


async def test_places_are_upserted_and_reused(signed, fakes, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    first = (await signed.get(URL, params={"q": "a", "near": NEAR})).json()
    second = (await signed.get(URL, params={"q": "b", "near": NEAR})).json()
    assert [i["id"] for i in first] == [i["id"] for i in second]
    assert await db_session.scalar(select(func.count()).select_from(Place)) == 2


async def test_cache_answers_repeat_without_providers(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    await signed.get(URL, params={"q": "Hotel", "near": NEAR})
    await signed.get(URL, params={"q": " hotel ", "near": "10.201,56.171"})
    assert len(fakes.photon.calls) == 1 and len(fakes.geocoder.calls) == 1


async def test_failing_photon_degrades_to_addresses(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon.error = GeocodingError("down")
    r = await signed.get(URL, params={"q": "h", "near": NEAR})
    assert r.status_code == 200
    assert [i["kind"] for i in r.json()] == ["address"]


async def test_failing_geocoder_degrades_to_lodging(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.geocoder.error = GeocodingNotConfiguredError("no key")
    r = await signed.get(URL, params={"q": "h", "near": NEAR})
    assert r.status_code == 200
    assert [i["name"] for i in r.json()] == ["Hotel Aarhus"]


async def test_degraded_answer_is_not_cached(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon.error = GeocodingError("down")
    await signed.get(URL, params={"q": "h", "near": NEAR})
    fakes.photon.error = None
    r = await signed.get(URL, params={"q": "h", "near": NEAR})
    assert [i["kind"] for i in r.json()] == ["hotel", "address"]


async def test_all_sources_failing_is_502(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon = None
    fakes.overpass.error = PoiError("down")
    fakes.geocoder.error = GeocodingError("down")
    assert (await signed.get(URL, params={"q": "h", "near": NEAR})).status_code == 502


async def test_provider_rate_limit_is_429_with_retry_after(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon = None
    fakes.overpass.error = PoiRateLimitedError("busy", 30)
    fakes.geocoder.error = GeocodingError("down")
    r = await signed.get(URL, params={"q": "h", "near": NEAR})
    assert r.status_code == 429
    assert r.headers["Retry-After"] == "30"


async def test_rate_limit_with_a_working_source_still_answers(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon = None
    fakes.overpass.error = PoiRateLimitedError("busy", 30)
    r = await signed.get(URL, params={"q": "h", "near": NEAR})
    assert r.status_code == 200


async def test_exceeding_place_search_limit_is_429_with_retry_after(  # type: ignore[no-untyped-def]
    signed, fakes, settings
) -> None:
    limit = 3
    app = signed._transport.app
    app.dependency_overrides[get_settings] = lambda: settings.model_copy(
        update={"place_search_rate_limit": limit}
    )
    for _ in range(limit):
        assert (await signed.get(URL, params={"q": "hotel", "near": NEAR})).status_code == 200
    calls = len(fakes.photon.calls)
    r = await signed.get(URL, params={"q": "hotel", "near": NEAR})
    assert r.status_code == 429
    assert r.headers["Retry-After"] == "60"
    assert len(fakes.photon.calls) == calls  # no provider reached


async def test_control_characters_are_stripped_before_the_overpass_search(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon = None
    r = await signed.get(URL, params={"q": "hos\x01tel", "near": NEAR})
    assert r.status_code == 200
    assert [c[0] for c in fakes.overpass.calls] == ["hos tel"]


async def test_query_of_only_control_characters_is_422(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    fakes.photon = None
    r = await signed.get(URL, params={"q": "\x01\x02", "near": NEAR})
    assert r.status_code == 422
    assert fakes.overpass.calls == [] and fakes.geocoder.calls == []


async def test_blank_query_is_422_and_no_provider_is_called(signed, fakes) -> None:  # type: ignore[no-untyped-def]
    r = await signed.get(URL, params={"q": "   ", "near": NEAR})
    assert r.status_code == 422
    assert fakes.photon.calls == [] and fakes.overpass.calls == [] and fakes.geocoder.calls == []


async def test_photon_gets_the_users_language(signed, fakes, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    assert (await signed.get(URL, params={"q": "hotel", "near": NEAR})).status_code == 200
    assert fakes.photon.calls[-1][2] == "en"
    await db_session.execute(update(User).values(locale="de"))
    await db_session.commit()
    assert (await signed.get(URL, params={"q": "hostel", "near": NEAR})).status_code == 200
    assert fakes.photon.calls[-1][2] == "de"
