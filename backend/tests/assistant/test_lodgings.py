import json
import uuid

import pytest

from rumbo.integrations.geocoding import (
    GeocodedPlace,
    GeocodingError,
    get_accommodation_search,
    get_geocoder,
)
from rumbo.integrations.pois import PoiError, get_poi_source
from rumbo.integrations.pois.overpass import LodgingResult
from rumbo.trips.models import Place
from tests.helpers.ai import KEY
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool


def _g(ref: str, name: str) -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=-9.42,
        latitude=38.8,
        address="Sintra",
        country_code="PT",
        timezone="Europe/Lisbon",
        category="hotel",
        external_ref=ref,
    )


class FakePhoton:
    def __init__(self) -> None:
        self.results = [_g("osm:node/10", "Hotel Sintra"), _g("osm:node/11", "Hostel Sintra")]
        self.calls: list[tuple] = []

    async def search(self, query, near=None, *, lang="en", limit=10):  # type: ignore[no-untyped-def]
        self.calls.append((query, near, lang))
        return self.results


class FakeOverpass:
    def __init__(self) -> None:
        self.error: Exception | None = None

    async def search_lodging_by_name(self, name, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        if self.error:
            raise self.error
        return [LodgingResult("way/2", "Overpass Inn", -9.4, 38.8, "hostel", "PT")]


class FakeGeocoder:
    error = False

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        if self.error:
            raise GeocodingError("down")
        return []


@pytest.fixture
def fakes(make_actor):  # type: ignore[no-untyped-def]
    class Fakes:
        photon: FakePhoton | None = FakePhoton()
        overpass = FakeOverpass()
        geocoder = FakeGeocoder()

    return Fakes()


@pytest.fixture
async def chat(make_actor, db_session, fakes, llm):  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    app = a.client._transport.app
    app.dependency_overrides[get_accommodation_search] = lambda: fakes.photon
    app.dependency_overrides[get_poi_source] = lambda: fakes.overpass
    app.dependency_overrides[get_geocoder] = lambda: fakes.geocoder
    return a, tid, d1, d2, sid, make_actor


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        if block:
            name, data = block.split("\n", 1)
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


def _tool_results(llm) -> list[str]:  # type: ignore[no-untyped-def]
    out = []
    for req in llm.requests:
        for m in req.messages:
            for p in m.content:
                if getattr(p, "type", None) == "tool_result":
                    out.append(p.content)
    return out


async def _search(a, llm, sid) -> str:  # type: ignore[no-untyped-def]
    """Runs a search turn and returns the first Hotel Sintra place id."""
    llm.script = [
        reply(
            tool(
                "search_accommodation",
                "s1",
                query="Sintra hotel",
                near={"longitude": -9.4, "latitude": 38.8},
            )
        ),
        reply("Found some."),
    ]
    await send_message(a, sid, "find a hotel")
    data = json.loads(
        _tool_results(llm)[-1].removeprefix("<tool_data>").removesuffix("</tool_data>")
    )
    return next(p["place_id"] for p in data["places"] if p["name"] == "Hotel Sintra")


async def _propose(a, llm, sid, **args):  # type: ignore[no-untyped-def]
    llm.script = [
        reply(tool("set_lodging", "l1", summary="Stay in Sintra", **args)),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "book it"))
    return events, next((d for n, d in events if n == "proposal"), None)


async def _lodgings(a, tid):  # type: ignore[no-untyped-def]
    return (await a.get(f"/api/trips/{tid}/lodgings")).json()


async def test_search_accommodation_returns_places_with_ids(chat, llm, fakes) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    uuid.UUID(pid)
    assert fakes.photon.calls[0][0] == "Sintra hotel"
    assert await _lodgings(a, tid) == []


async def test_search_accommodation_failure_is_a_tool_error(chat, llm, fakes) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    fakes.photon = None
    fakes.geocoder.error = True
    fakes.overpass.error = PoiError("down")
    llm.script = [
        reply(tool("search_accommodation", "s1", query="x", near={"longitude": 1, "latitude": 1})),
        reply("sorry"),
    ]
    events = _events(await send_message(a, sid, "find"))
    assert events[-1][0] == "done"
    assert "unavailable" in _tool_results(llm)[-1]


async def test_search_accommodation_rejects_extra_input(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    llm.script = [reply(tool("search_accommodation", "s1", query="x", evil=1)), reply("ok")]
    await send_message(a, sid, "find")
    assert "Invalid arguments" in _tool_results(llm)[-1]


async def test_proposal_stores_nothing_and_confirm_creates_lodging(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    events, card = await _propose(a, llm, sid, place_id=pid, day_ids=[d1["id"], d2["id"]])
    assert card is not None and card["status"] == "pending"
    op = card["ops"][0]
    assert op["op"] == "set_lodging" and op["label"]
    assert op["code"] == "lodging_add" and op["params"]["first"] == 1 and op["params"]["last"] == 2
    assert await _lodgings(a, tid) == []  # nothing written before confirm
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    [lodging] = await _lodgings(a, tid)
    assert lodging["place_id"] == pid and lodging["day_ids"] == [d1["id"], d2["id"]]
    days = (await a.get(f"/api/trips/{tid}/days")).json()
    assert {d["lodging_id"] for d in days} == {lodging["id"]}


async def test_confirm_moves_lodging_to_other_days(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    created = await a.post(f"/api/trips/{tid}/lodgings", {"place_id": pid, "day_ids": [d1["id"]]})
    assert created.status_code == 201, created.text
    lid = created.json()["id"]
    _, card = await _propose(a, llm, sid, lodging_id=lid, place_id=pid, day_ids=[d2["id"]])
    assert card is not None
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    [lodging] = await _lodgings(a, tid)
    assert lodging["id"] == lid and lodging["day_ids"] == [d2["id"]]


async def test_confirm_removes_lodging(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    lid = (
        await a.post(f"/api/trips/{tid}/lodgings", {"place_id": pid, "day_ids": [d1["id"]]})
    ).json()["id"]
    _, card = await _propose(a, llm, sid, lodging_id=lid, remove=True)
    assert card is not None and card["ops"][0]["label"]
    assert len(await _lodgings(a, tid)) == 1
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 200
    assert await _lodgings(a, tid) == []


async def test_reject_leaves_data_unchanged(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    _, card = await _propose(a, llm, sid, place_id=pid, day_ids=[d1["id"]])
    assert card is not None
    r = await a.post(f"/api/chat-messages/{card['message_id']}/reject")
    assert r.status_code == 200 and r.json()["proposal_status"] == "rejected"
    assert await _lodgings(a, tid) == []
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 409


async def test_refuses_place_not_from_search_or_trip(chat, llm, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    cached = Place(
        name="Never searched",
        location=(1.0, 2.0),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref="osm:node/999",
    )
    db_session.add(cached)
    await db_session.commit()
    for pid in (str(uuid.uuid4()), str(cached.id)):
        _, card = await _propose(a, llm, sid, place_id=pid, day_ids=[d1["id"]])
        assert card is None
        assert "Place unknown" in _tool_results(llm)[-1]
    assert await _lodgings(a, tid) == []


async def test_refuses_foreign_day_and_lodging(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, make_actor = chat
    pid = await _search(a, llm, sid)
    b = await make_actor("b@example.com")
    other_trip = (await b.post("/api/trips", {"title": "X", "travel_style": "road_trip"})).json()
    foreign_day = (await b.post(f"/api/trips/{other_trip['id']}/days", {"title": "F"})).json()
    _, card = await _propose(a, llm, sid, place_id=pid, day_ids=[foreign_day["id"]])
    assert card is None and "Day not found" in _tool_results(llm)[-1]
    _, card = await _propose(a, llm, sid, lodging_id=str(uuid.uuid4()), remove=True)
    assert card is None and "Lodging not found" in _tool_results(llm)[-1]


async def test_refuses_days_that_already_have_another_lodging(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    await a.post(f"/api/trips/{tid}/lodgings", {"place_id": pid, "day_ids": [d1["id"]]})
    _, card = await _propose(a, llm, sid, place_id=pid, day_ids=[d1["id"], d2["id"]])
    assert card is None and "already" in _tool_results(llm)[-1]


async def test_strict_input(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    for args in (
        {"place_id": pid},  # no days
        {"day_ids": [d1["id"]]},  # no place
        {"remove": True},  # no lodging
        {"place_id": pid, "day_ids": [d1["id"]], "remove": True},
        {"place_id": pid, "day_ids": [d1["id"]], "extra": 1},
        {"place_id": pid, "day_ids": []},
    ):
        _, card = await _propose(a, llm, sid, **args)
        assert card is None, args
        assert "Invalid arguments" in _tool_results(llm)[-1]


async def test_viewer_cannot_propose(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, make_actor = chat
    pid = await _search(a, llm, sid)
    v = await make_actor("viewer@example.com")
    assert (await a.invite(tid, "viewer@example.com", "viewer")).status_code == 201
    vsid = (await v.post(f"/api/trips/{tid}/chat-sessions", {})).json()["id"]
    await v.client.put(
        "/api/ai-settings/providers/anthropic",
        json={"api_key": KEY},
        headers=v._headers(),
    )
    _, card = await _propose(v, llm, vsid, place_id=pid, day_ids=[d1["id"]])
    assert card is None
    assert "role" in _tool_results(llm)[-1]
    assert await _lodgings(a, tid) == []


async def test_confirm_is_stale_when_a_day_got_another_lodging(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    _, card = await _propose(a, llm, sid, place_id=pid, day_ids=[d1["id"]])
    assert card is not None
    r = await a.post(f"/api/trips/{tid}/lodgings", {"place_id": pid, "day_ids": [d1["id"]]})
    assert r.status_code == 201
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409
    assert len(await _lodgings(a, tid)) == 1
    msgs = (await a.get(f"/api/chat-sessions/{sid}/messages")).json()
    assert [m["proposal_status"] for m in msgs if m["proposal"]] == ["rejected"]


async def test_confirm_is_stale_when_day_was_deleted(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    _, card = await _propose(a, llm, sid, place_id=pid, day_ids=[d2["id"]])
    assert card is not None
    assert (await a.delete(f"/api/trips/{tid}/days/{d2['id']}")).status_code == 204
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 409
    assert await _lodgings(a, tid) == []


async def test_get_trip_and_get_day_expose_lodgings(chat, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, sid, _ = chat
    pid = await _search(a, llm, sid)
    lid = (
        await a.post(f"/api/trips/{tid}/lodgings", {"place_id": pid, "day_ids": [d1["id"]]})
    ).json()["id"]
    llm.script = [
        reply(tool("get_trip", "g1"), tool("get_day", "g2", day_id=d1["id"])),
        reply("ok"),
    ]
    await send_message(a, sid, "overview")
    results = _tool_results(llm)[-2:]
    assert lid in results[0] and "Hotel Sintra" in results[0]
    assert lid in results[1]


async def test_search_accommodation_country_is_normalised_or_left_out(chat, llm, fakes) -> None:  # type: ignore[no-untyped-def]
    import dataclasses

    a, tid, d1, d2, sid, _ = chat
    fakes.photon.results = [
        dataclasses.replace(fakes.photon.results[0], country_code="ZZ"),  # Sintra: PT by point
        dataclasses.replace(
            fakes.photon.results[1], country_code="", longitude=-30.0, latitude=-30.0
        ),
    ]
    await _search(a, llm, sid)
    raw = _tool_results(llm)[-1]
    data = json.loads(raw.removeprefix("<tool_data>").removesuffix("</tool_data>"))
    by_name = {p["name"]: p for p in data["places"]}
    assert by_name["Hotel Sintra"]["country"] == "PT"
    assert "country" not in by_name["Hostel Sintra"]
    assert "ZZ" not in raw
