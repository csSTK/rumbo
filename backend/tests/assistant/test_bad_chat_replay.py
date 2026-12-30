"""The situations of a bad city-trip chat, replayed on an invented Copenhagen trip (rumbo-3v4h.8).

The scripted model makes the careless calls that led to each incident; the assertions are about
what the server then tells the model and stores. A real model's wording is not tested here.
"""

import json
import uuid
from datetime import date
from typing import Any

import pytest

from rumbo.holidays.models import PublicHoliday
from rumbo.integrations.geocoding import GeocodedPlace, get_geocoder
from rumbo.integrations.holidays.nager import NagerHolidaySource
from rumbo.integrations.llm.types import ToolResultPart
from rumbo.trips.models import Place
from tests.helpers.ai import KEY
from tests.helpers.assistant import send_message
from tests.helpers.llm import reply, tool

START, END = "2026-12-31", "2027-01-07"  # 8 days: 7 nights in Copenhagen, then 1 in Helsingor


class Copenhagen:
    """The trip: a zoo stop on day 7, the last day of the first stay."""

    def __init__(self, actor: Any, tid: str, sid: str, stays: list[str], zoo: str) -> None:
        self.a, self.tid, self.sid, self.zoo = actor, tid, sid, zoo
        self.first, self.second = stays

    async def days(self) -> list[dict[str, Any]]:
        return (await self.a.get(f"/api/trips/{self.tid}/days")).json()  # type: ignore[no-any-return]

    async def nights(self) -> list[tuple[str, int]]:
        rows = (await self.a.get(f"/api/trips/{self.tid}/stays")).json()
        return [(s["id"], s["nights"]) for s in rows]


def _place(name: str, lon: float, lat: float, bbox: list[float] | None = None) -> Place:
    return Place(
        name=name,
        location=(lon, lat),
        bbox=bbox,
        country_code="DK",
        timezone="Europe/Copenhagen",
        external_ref=f"test-{uuid.uuid4().hex}",
    )


@pytest.fixture
async def trip(make_actor, db_session, llm) -> Copenhagen:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.client.put(
        "/api/ai-settings/providers/anthropic", json={"api_key": KEY}, headers=a._headers()
    )
    assert r.status_code == 200, r.text
    city = _place("Copenhagen", 12.57, 55.68, [12.45, 55.61, 12.65, 55.73])
    coast = _place("Helsingor", 12.61, 56.03, [12.55, 56.00, 12.66, 56.06])
    zoo = _place("Copenhagen Zoo", 12.52, 55.67)
    db_session.add_all([city, coast, zoo])
    await db_session.commit()
    r = await a.post(
        "/api/trips",
        {"title": "New Year", "travel_style": "city_trip", "start_date": START, "end_date": END},
    )
    assert r.status_code == 201, r.text
    tid = r.json()["id"]
    stays = []
    for place, nights in ((city, 7), (coast, 1)):
        r = await a.post(f"/api/trips/{tid}/stays", {"place_id": str(place.id), "nights": nights})
        assert r.status_code == 201, r.text
        stays.append(r.json()["id"])
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    assert [d["stay_id"] for d in days] == [stays[0]] * 7 + [stays[1]]
    r = await a.post(
        f"/api/trips/{tid}/days/{days[6]['id']}/stops",
        {"place_id": str(zoo.id), "duration_minutes": 180, "notes": "tickets booked"},
    )
    assert r.status_code == 201, r.text
    sid = (await a.post(f"/api/trips/{tid}/chat-sessions", {})).json()["id"]
    return Copenhagen(a, tid, sid, stays, r.json()["id"])


def _events(text: str) -> list[tuple[str, dict[str, Any]]]:
    out = []
    for block in text.strip().split("\n\n"):
        if block.startswith("event: "):
            name, data = block.split("\n", 1)
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def _turn(trip, llm, *script, text="hi") -> str:  # type: ignore[no-untyped-def]
    llm.script = list(script)
    r = await send_message(trip.a, trip.sid, text)
    assert "event: done" in r.text, r.text
    return r.text  # type: ignore[no-any-return]


async def _call(trip, llm, name: str, **args: Any):  # type: ignore[no-untyped-def]
    """One tool call by the model: the proposal card (or None) and the result it got back."""
    text = await _turn(trip, llm, reply(tool(name, "c1", **args)), reply("Here you go."))
    card = next((d for n, d in _events(text) if n == "proposal"), None)
    result = llm.requests[-1].messages[-1].content[0].content
    return card, result


def _data(result: str) -> dict[str, Any]:
    assert result.startswith("<tool_data>"), result
    return json.loads(result.split("<tool_data>")[1].split("</tool_data>")[0])  # type: ignore[no-any-return]


async def _confirm(trip, card) -> None:  # type: ignore[no-untyped-def]
    r = await trip.a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text


async def test_confirmed_proposal_is_marked_confirmed_in_the_next_request(  # type: ignore[no-untyped-def]
    trip, llm
) -> None:
    first = (await trip.days())[0]
    card, _ = await _call(
        trip,
        llm,
        "propose_changes",
        summary="Name the first day",
        ops=[{"op": "rename_day", "day_id": first["id"], "title": "Fireworks"}],
    )
    assert card is not None
    await _confirm(trip, card)
    assert (await trip.days())[0]["title"] == "Fireworks"

    await _turn(trip, llm, reply("ok"), text="did that work?")

    results = [
        p.content
        for m in llm.requests[-1].messages
        for p in m.content
        if isinstance(p, ToolResultPart)
    ]
    assert len(results) == 1
    assert "<proposal_outcome>confirmed" in results[0], results[0]


async def test_shrinking_the_first_stay_keeps_the_zoo_stop(trip, llm) -> None:  # type: ignore[no-untyped-def]
    # careless: shortens the stay without a word about the stop on the removed day
    card, result = await _call(
        trip, llm, "set_stay_nights", stay_id=trip.first, nights=6, summary="One night less"
    )
    assert card is not None, result
    await _confirm(trip, card)

    assert await trip.nights() == [(trip.first, 6), (trip.second, 1)]
    days = await trip.days()
    kept = {
        s["id"]: (i + 1, s["notes"], s["duration_minutes"])
        for i, d in enumerate(days)
        for s in d["stops"]
    }
    assert kept == {trip.zoo: (6, "tickets booked", 180)}
    assert [o["op"] for o in card["ops"]] == ["set_stay_nights", "move_stop"]
    assert _data(result)["affected_stops"] == [
        {"name": "Copenhagen Zoo", "from_day": 7, "to_day": 6}
    ]


async def test_one_card_shrinks_and_extends_with_the_right_dates_for_the_last_two_nights(  # type: ignore[no-untyped-def]
    trip, llm
) -> None:
    # careless: two nights changes, no stop handling and no dates of its own
    card, result = await _call(
        trip,
        llm,
        "propose_changes",
        summary="Last two nights at the coast",
        ops=[
            {"op": "set_stay_nights", "stay_id": trip.first, "nights": 6},
            {"op": "set_stay_nights", "stay_id": trip.second, "nights": 2},
        ],
    )
    assert card is not None, result

    # what the model is told, so it does not have to work the dates out itself
    data = _data(result)
    assert data.get("stays") == [
        {
            "name": "Copenhagen",
            "nights": 6,
            "first_day": 1,
            "last_day": 6,
            "arrive": "2026-12-31",
            "leave": "2027-01-06",
        },
        {
            "name": "Helsingor",
            "nights": 2,
            "first_day": 7,
            "last_day": 8,
            "arrive": "2027-01-06",
            "leave": "2027-01-08",
        },
    ], result
    assert data["trip_end_date"] == END

    await _confirm(trip, card)
    assert await trip.nights() == [(trip.first, 6), (trip.second, 2)]
    days = await trip.days()
    assert [d["stay_id"] for d in days] == [trip.first] * 6 + [trip.second] * 2
    assert [s["id"] for s in days[5]["stops"]] == [trip.zoo]
    r = await trip.a.get(f"/api/trips/{trip.tid}")
    assert (r.json()["start_date"], r.json()["end_date"]) == (START, END)


class WorldGeocoder:
    """Hits far apart on the map, whatever bias or box is asked for, as a
    provider that only favours them."""

    HITS = (
        ("Cafe Upstate, US", -75.49, 43.89, "US"),
        ("Cafe Nyhavn", 12.59, 55.68, "DK"),
        ("Cafe Riga, Latvia", 24.11, 56.95, "LV"),
    )

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        return [
            GeocodedPlace(
                name=name,
                longitude=lon,
                latitude=lat,
                address=None,
                country_code=country,
                timezone="Europe/Copenhagen",
                category="cafe",
                external_ref=f"ext-{uuid.uuid4().hex}",
            )
            for name, lon, lat, country in self.HITS
        ]


async def test_search_does_not_offer_us_or_latvian_places(trip, llm) -> None:  # type: ignore[no-untyped-def]
    trip.a.client._transport.app.dependency_overrides[get_geocoder] = WorldGeocoder

    # careless: a bare query without any anchor
    _, result = await _call(trip, llm, "search_places", query="cafe")

    assert [p["name"] for p in _data(result)["places"]] == ["Cafe Nyhavn"], result


async def test_skipped_packing_items_are_reported(trip, llm) -> None:  # type: ignore[no-untyped-def]
    card, _ = await _call(
        trip,
        llm,
        "propose_checklist_items",
        summary="Winter gear",
        items=[{"title": "Warm hat"}, {"title": "Passport"}],
    )
    assert card is not None
    await _confirm(trip, card)

    # careless: suggests what is already on the list, and one title twice
    titles = ["warm hat", "Gloves", "PASSPORT", "Scarf", "gloves"]
    card, result = await _call(
        trip,
        llm,
        "propose_checklist_items",
        summary="More gear",
        items=[{"title": t} for t in titles],
    )
    assert card is not None, result
    data = _data(result)
    assert data.get("added") == ["Gloves", "Scarf"], result
    assert data.get("skipped") == ["warm hat", "PASSPORT", "gloves"], result
    assert [i["title"] for i in card["ops"][0]["params"]["items"]] == ["Gloves", "Scarf"]


async def test_the_1_january_holiday_is_in_the_context(  # type: ignore[no-untyped-def]
    trip, db_session, llm, monkeypatch
) -> None:
    async def no_call(*_args: object) -> None:
        raise AssertionError("the chat context must not call the holiday provider")

    monkeypatch.setattr(NagerHolidaySource, "fetch", no_call)
    db_session.add(
        PublicHoliday(
            country="DK",
            year=2027,
            date=date(2027, 1, 1),
            local_name="Nytaarsdag",
            name="New Year's Day",
        )
    )
    await db_session.commit()

    await _turn(trip, llm, reply("ok"), text="what can we do on day 2?")

    context = llm.requests[-1].messages[-1].content[0].text
    assert (
        "Public holiday: <untrusted>2027-01-01 DK: Nytaarsdag (New Year's Day)</untrusted>"
        in context.splitlines()
    ), context
