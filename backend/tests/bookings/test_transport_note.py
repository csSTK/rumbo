"""The optional `note` on transport details and the numberless flight an assistant proposal
creates: what REST, sync and the email extraction accept (inbound email is untrusted)."""

from types import SimpleNamespace

from rumbo.bookings.extraction import _clean_details, _details_help
from tests.bookings.conftest import new_booking, new_trip
from tests.helpers.sync import _id, change, push

MARKER = "Estimated times, replace them with your booking."


async def test_rest_still_rejects_a_flight_without_a_number(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    r = await a.post(f"/api/trips/{t}/bookings", {"type": "flight", "details": {}})
    assert r.status_code == 422 and "flight_number" in r.text


async def test_sync_create_still_rejects_a_flight_without_a_number(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    res = (await push(a, change("bookings", _id(), {"trip_id": t, "type": "flight"}))).json()
    assert res["results"][0]["status"] == "rejected", res


async def test_rest_create_of_a_train_stores_the_note(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t, type="train", details={"note": MARKER})
    assert b["details"] == {"note": MARKER}


def test_extraction_help_hides_note_on_transport_types_only() -> None:
    lines = {line.split(":")[0].strip("- "): line for line in _details_help().split("\n")}
    for kind in ("flight", "train", "bus", "ferry"):
        assert "note" not in lines[kind], kind
    assert "note" in lines["other"]


def test_extraction_drops_an_llm_note_on_a_transport_type() -> None:
    items = [
        SimpleNamespace(key="train_number", value="ICE 1"),
        SimpleNamespace(key="note", value=MARKER),
    ]
    assert _clean_details("train", items) == {"train_number": "ICE 1"}
    other = [SimpleNamespace(key="note", value="hello")]
    assert _clean_details("other", other) == {"note": "hello"}


async def _numberless_flight(a, t, place):  # type: ignore[no-untyped-def]
    """A numberless flight as an assistant proposal stores it (the REST route refuses one)."""
    from sqlalchemy import update

    from rumbo.bookings.models import Booking

    b = await new_booking(a, t, type="flight", details={"flight_number": "XX 1"})
    await a.db.execute(
        update(Booking).where(Booking.id == b["id"]).values(details={"note": MARKER})
    )
    await a.db.commit()
    return b


async def test_unchanged_numberless_flight_details_can_be_patched(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await _numberless_flight(a, t, None)
    r = await a.patch(
        f"/api/trips/{t}/bookings/{b['id']}",
        {"details": {"note": MARKER}, "provider": "Air"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["details"] == {"note": MARKER}


async def test_unchanged_numberless_flight_details_can_be_pushed_by_sync(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await _numberless_flight(a, t, None)
    res = (
        await push(
            a,
            change("bookings", b["id"], {"details": {"note": MARKER}, "provider": "Air"}, 1),
        )
    ).json()["results"][0]
    assert res["status"] == "applied", res


async def test_a_flight_with_a_number_cannot_lose_it_by_patch(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t, type="flight", details={"flight_number": "TP 1"})
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"details": {}})
    assert r.status_code == 422
