"""Fake geocoder, router and lodging search for planner draft and reflow tests (no network)."""

from rumbo.integrations.geocoding import GeocodedPlace
from rumbo.integrations.routing import RoutedLeg


class FakeGeocoder:
    """Resolves a query when its text contains a known hint; `missing` hints find nothing."""

    def __init__(self, missing: tuple[str, ...] = ()) -> None:
        self.missing = missing
        self.calls: list[tuple[str, tuple[float, float] | None]] = []
        self.langs: list[str | None] = []
        self.error: Exception | None = None

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        self.calls.append((query, near))
        self.langs.append(lang)
        if self.error:
            raise self.error
        if any(m in query for m in self.missing):
            return []
        n = len({q for q, _ in self.calls})
        return [
            GeocodedPlace(
                name=f"Found {query}",
                longitude=-9.0 + n * 0.1,
                latitude=38.0 + n * 0.1,
                address=None,
                country_code="PT",
                timezone="Europe/Lisbon",
                category=None,
                external_ref=f"fake:{query}",
            )
        ]


class FakeRouter:
    def __init__(self, duration_s: int = 3600, countries: tuple[str, ...] = ()) -> None:
        self.calls: list[tuple] = []
        self.duration_s = duration_s
        self.countries = countries
        self.result = None
        self.dimensions: list = []  # the `dimensions` of every call, parallel to `calls`

    async def route(self, origin, destination, profile, *, dimensions=None):  # type: ignore[no-untyped-def]
        self.calls.append((origin, destination, profile))
        self.dimensions.append(dimensions)
        if isinstance(self.result, Exception):
            raise self.result
        if self.result is not None:
            return self.result
        return RoutedLeg(
            distance_m=50_000,
            duration_s=self.duration_s,
            geometry=[origin, destination],
            countries=self.countries,
        )


class FakeLodgingSearch:
    """Stands in for `search_accommodation` in draft jobs: a hint containing a `missing` text
    finds nothing, `error` is raised instead of answering; hits are stored as shared places."""

    def __init__(self, missing: tuple[str, ...] = ()) -> None:
        self.missing = missing
        self.error: Exception | None = None
        self.calls: list[dict] = []

    async def __call__(self, db, *, query, near, bbox, lang):  # type: ignore[no-untyped-def]
        from sqlalchemy import select

        from rumbo.pois.schemas import AccommodationOut
        from rumbo.pois.service import to_out
        from rumbo.trips.models import Place

        self.calls.append({"query": query, "near": near, "bbox": bbox, "lang": lang})
        if self.error:
            raise self.error
        if any(m in query for m in self.missing):
            return []
        ref = f"fake-lodging:{query}"
        place = await db.scalar(select(Place).where(Place.external_ref == ref))
        if place is None:
            place = Place(
                name=f"Hotel {query}",
                location=near,
                country_code="PT",
                timezone="Europe/Lisbon",
                external_ref=ref,
            )
            db.add(place)
            await db.flush()
        return [AccommodationOut(**to_out(place).model_dump(), kind="hotel")]
