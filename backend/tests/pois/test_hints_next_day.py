import uuid

from rumbo.trips.models import Day
from tests.helpers.pois import _place, _setup, _stop


def _url(trip_id: str, day: Day) -> str:
    return f"/api/trips/{trip_id}/days/{day.id}/hints"


async def test_transport_skips_empty_day(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, d1 = await _setup(alice, db_session)
    d2 = Day(trip_id=uuid.UUID(trip_id), position=2)
    db_session.add(d2)
    await db_session.flush()
    await _stop(db_session, d0, 0, await _place(db_session, "Lagos", -8.6, 37.1))
    # d1 is empty; d2 has stops, so its first stop is the transport destination.
    await _stop(db_session, d2, 0, await _place(db_session, "Faro", -7.9, 37.0))
    await _stop(db_session, d2, 1, await _place(db_session, "Tavira", -7.6, 37.1))
    body = (await alice.get(_url(trip_id, d0))).json()
    by_provider = {link["provider"]: link["url"] for link in body["links"]}
    assert "rome2rio" in by_provider, body["links"]
    assert by_provider["rome2rio"].endswith("/map/Lagos/Faro")
    assert "flixbus" in by_provider, body["links"]
    assert "rideDate=03.05.2026" in by_provider["flixbus"]
    assert "arrivalCity=Faro" in by_provider["flixbus"]


async def test_last_day_with_stops_has_no_transport_link(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, d0, d1 = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    await _stop(db_session, d1, 0, await _place(db_session, "B", -8.0, 39.0))
    body = (await alice.get(_url(trip_id, d1))).json()
    assert {link["kind"] for link in body["links"]} == {"accommodation"}
