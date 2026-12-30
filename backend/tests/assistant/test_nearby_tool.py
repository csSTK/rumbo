"""search_nearby: places of one type around a stop, stay or the default anchor, through the
shared POI cache and per-user POI limit (the POI source is a fake at the adapter)."""

import dataclasses
import json
import uuid

from rumbo.assistant.tools import ToolContext, run_tool, specs_for_role
from rumbo.assistant.tools.base import NearbySearch, ToolError
from rumbo.common.geo import haversine_m
from rumbo.common.ratelimit import RateLimiter
from rumbo.integrations.pois import (
    PoiCategory,
    PoiDailyLimitError,
    PoiError,
    PoiRateLimitedError,
    get_poi_source,
)
from rumbo.pois.service import new_cache
from rumbo.trips.models import Place, Stop
from tests.assistant.test_chat import _events
from tests.assistant.test_tools import _city, _ctx, _empty_trip, _trip, _user
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool
from tests.pois.test_poi_api import FakeSource, _poi

LON, LAT = -8.61, 41.15  # the stop of `_trip`


def _cafe(n: int, north_deg: float, **kw):  # type: ignore[no-untyped-def]
    values = {"name": f"Cafe {n}", "longitude": LON, "latitude": LAT + north_deg, **kw}
    return _poi(f"node/{n}", PoiCategory.CAFE, **values)


def _source(*cafes) -> FakeSource:  # type: ignore[no-untyped-def]
    source = FakeSource()
    source.by_category = {PoiCategory.CAFE: list(cafes)}
    return source


def _with_nearby(ctx: ToolContext, source: FakeSource) -> ToolContext:
    return dataclasses.replace(ctx, poi_search=NearbySearch(lambda: source, new_cache()))


async def _nearby(ctx, **args):  # type: ignore[no-untyped-def]
    r = await run_tool(ctx, "search_nearby", args)
    return r, (None if r.is_error else json.loads(r.content))


async def test_returns_named_cafes_nearest_first_within_the_radius_at_most_eight(
    db_session,
) -> None:
    u = await _user(db_session)
    t, _, stops, _ = await _trip(db_session, u)
    near = [_cafe(n, n * 0.001, opening_hours="Mo-Su 09:00-18:00") for n in range(10, 0, -1)]
    source = _source(_cafe(98, 0.0001, name=None), _cafe(99, 0.1), *near)
    ctx = _with_nearby(_ctx(db_session, u, t, "viewer"), source)
    r, data = await _nearby(ctx, category="cafe", near_stop_id=str(stops[0].id))
    assert not r.is_error, r.content
    assert [p["name"] for p in data["places"]] == [f"Cafe {n}" for n in range(1, 9)]
    first = data["places"][0]
    assert first["category"] == "cafe" and first["opening_hours"] == "Mo-Su 09:00-18:00"
    assert 100 <= first["distance_m"] <= 125
    assert {uuid.UUID(p["place_id"]) for p in data["places"]} == ctx.known_place_ids
    assert "osm" not in r.content
    assert source.calls[0][:4] == ("around", (LON, LAT), 2800, [PoiCategory.CAFE])
    # a smaller radius
    _, data = await _nearby(ctx, category="cafe", near_stop_id=str(stops[0].id), radius_km=0.5)
    assert [p["name"] for p in data["places"]] == [f"Cafe {n}" for n in range(1, 5)]


async def test_the_provider_circle_covers_the_requested_one_around_a_non_round_anchor(
    db_session,
) -> None:
    u = await _user(db_session)
    t, days, _ = await _empty_trip(db_session, u)
    anchor = (-8.6149, 41.1549)  # rounds to (-8.61, 41.15), almost 700 m away
    place = await _city(db_session, "Corner", anchor)
    stop = Stop(day_id=days[0].id, position=0, place_id=place.id, kind="sight")
    db_session.add(stop)
    await db_session.flush()
    degree_m = 111_195  # of latitude
    inside = _cafe(1, 0, longitude=anchor[0], latitude=anchor[1] + 190 / degree_m)
    outside = _cafe(2, 0, longitude=anchor[0], latitude=anchor[1] + 210 / degree_m)
    source = _source(inside, outside)
    ctx = _with_nearby(_ctx(db_session, u, t, "viewer"), source)
    _, data = await _nearby(ctx, category="cafe", near_stop_id=str(stop.id), radius_km=0.2)
    assert [p["name"] for p in data["places"]] == ["Cafe 1"]
    _, point, radius_m, *_ = source.calls[0]
    assert haversine_m(point, anchor) + 200 <= radius_m  # type: ignore[arg-type]


async def test_unnamed_camper_places_are_kept(db_session) -> None:
    u = await _user(db_session)
    t, _, stops, _ = await _trip(db_session, u)
    source = FakeSource()
    source.by_category = {
        PoiCategory.DUMP_STATION: [
            _poi("node/5", PoiCategory.DUMP_STATION, name=None, longitude=LON, latitude=LAT)
        ]
    }
    ctx = _with_nearby(_ctx(db_session, u, t, "viewer"), source)
    _, data = await _nearby(ctx, category="dump_station")
    assert [p["name"] for p in data["places"]] == ["Dump station"]


async def test_searches_around_a_stay_and_the_default_anchor(db_session) -> None:
    u = await _user(db_session)
    porto = await _city(db_session, "Porto", (LON, LAT))
    lisbon = await _city(db_session, "Lisbon", (-9.14, 38.72))
    t, days, stays = await _empty_trip(db_session, u, stays=[porto, lisbon])
    source = _source()
    ctx = _with_nearby(_ctx(db_session, u, t, "owner"), source)
    _, data = await _nearby(ctx, category="cafe")
    assert data["places"] == []
    assert source.calls[-1][1] == (LON, LAT)  # the first stay
    await _nearby(ctx, category="cafe", stay_id=str(stays[1].id))
    assert source.calls[-1][1] == (-9.14, 38.72)
    await _nearby(dataclasses.replace(ctx, view_day_id=days[1].id), category="cafe", radius_km=3)
    assert source.calls[-1][1:3] == ((-9.14, 38.72), 3800)  # the open day's stay


async def test_refuses_unknown_categories_foreign_ids_and_too_large_radius(db_session) -> None:
    u = await _user(db_session)
    t, _, stops, _ = await _trip(db_session, u)
    other = await _user(db_session)
    _, _, foreign_stops, _ = await _trip(db_session, other)
    _, _, foreign_stays = await _empty_trip(
        db_session, other, stays=[await _city(db_session, "X", (1.0, 1.0))]
    )
    source = _source(_cafe(1, 0.001))
    ctx = _with_nearby(_ctx(db_session, u, t, "viewer"), source)
    for args in (
        {"category": "coffee_roastery"},
        {"category": "aquarium"},  # only searchable as part of the indoor set
        {"category": "cafe", "near_stop_id": str(foreign_stops[0].id)},
        {"category": "cafe", "stay_id": str(foreign_stays[0].id)},
        {"category": "cafe", "near_stop_id": str(stops[0].id), "stay_id": str(uuid.uuid4())},
        {"category": "cafe", "radius_km": 500},
        {"category": "cafe", "trip_id": str(t.id)},
    ):
        r, _ = await _nearby(ctx, **args)
        assert r.is_error, args
        assert "Unknown tool" not in r.content
    assert source.calls == [] and ctx.known_place_ids == set()


async def test_a_trip_without_any_place_asks_for_an_anchor(db_session) -> None:
    u = await _user(db_session)
    t, _, _ = await _empty_trip(db_session, u)
    source = _source()
    r, _ = await _nearby(_with_nearby(_ctx(db_session, u, t, "owner"), source), category="cafe")
    assert r.is_error and "near_stop_id" in r.content and source.calls == []


async def test_provider_failures_are_tool_errors_without_details(db_session) -> None:
    u = await _user(db_session)
    t, _, _, _ = await _trip(db_session, u)
    source = _source()
    ctx = _with_nearby(_ctx(db_session, u, t, "viewer"), source)
    for error in (PoiError("boom"), PoiRateLimitedError("boom"), PoiDailyLimitError("boom")):
        source.error = error
        r, _ = await _nearby(ctx, category="cafe")
        assert r.is_error and "boom" not in r.content
        assert r.content not in ("Unknown tool.", "The tool failed. Try something else.")


def test_is_available_to_viewers() -> None:
    assert "search_nearby" in {s.name for s in specs_for_role("viewer")}


async def test_without_a_poi_source_the_tool_says_unavailable(db_session) -> None:
    u = await _user(db_session)
    t, _, _, _ = await _trip(db_session, u)
    r, _ = await _nearby(_ctx(db_session, u, t, "viewer"), category="cafe")
    assert r.is_error and "unavailable" in r.content
    assert issubclass(ToolError, Exception)


def _last_result(llm) -> str:  # type: ignore[no-untyped-def]
    part = llm.requests[-1].messages[-1].content[0]
    assert part.type == "tool_result"
    return part.content  # type: ignore[no-any-return]


async def test_chat_shares_cache_and_limit_with_explore_and_the_turn_continues(
    make_actor, db_session, llm
) -> None:
    a, _, _, _, _, sid, _, _ = await setup_chat(make_actor, db_session)
    source = _source(_cafe(1, 0.001, longitude=-9.5, latitude=38.781))
    source.by_category[PoiCategory.BAR] = []
    a.app.dependency_overrides[get_poi_source] = lambda: source
    a.app.state.poi_limiter = RateLimiter(1, 60)
    nearby = "/api/places/nearby?near=-9.5,38.78&category=cafe&radius_km=2.8"
    assert (await a.client.get(nearby)).status_code == 200  # uses up the limit of 1
    llm.script = [
        reply(tool("search_nearby", "a", category="cafe")),  # cached: costs nothing
        reply(tool("search_nearby", "b", category="bar")),  # over the limit
        reply("No bars for now."),
    ]
    events = _events(await send_message(a, sid))
    statuses = [d["status"] for e, d in events if e == "tool" and d["status"] != "running"]
    assert statuses == ["done", "error"]
    assert events[-1][0] == "done"
    assert "Too many" in _last_result(llm)
    assert len(source.calls) == 1


async def test_chat_search_counts_against_the_poi_limit(make_actor, db_session, llm) -> None:
    a, _, _, _, _, sid, _, _ = await setup_chat(make_actor, db_session)
    source = _source()
    a.app.dependency_overrides[get_poi_source] = lambda: source
    a.app.state.poi_limiter = RateLimiter(1, 60)
    llm.script = [reply(tool("search_nearby", "a", category="cafe")), reply("Nothing.")]
    await send_message(a, sid)
    assert len(source.calls) == 1
    r = await a.client.get("/api/places/nearby?near=2,2&category=fuel")
    assert r.status_code == 429


async def test_found_places_can_be_proposed_and_show_as_place_cards(
    make_actor, db_session, llm
) -> None:
    a, _, d1, _, _, sid, _, _ = await setup_chat(make_actor, db_session)
    cafe = Place(
        name="Cafe Uno",
        location=(-9.5, 38.781),
        country_code="PT",
        timezone="Europe/Lisbon",
        category="cafe",
        external_ref="osm:node/1",
    )
    db_session.add(cafe)
    await db_session.commit()
    source = _source(_cafe(1, 0, name="Cafe Uno", longitude=-9.5, latitude=38.781))
    a.app.dependency_overrides[get_poi_source] = lambda: source
    ops = [{"op": "add_stop", "day_id": d1["id"], "place_id": str(cafe.id)}]
    llm.script = [reply(tool("search_nearby", "a", category="cafe")), reply("Try Cafe Uno.")]
    events = _events(await send_message(a, sid))
    assert [p["name"] for p in events[-1][1]["places"]] == ["Cafe Uno"]
    # a later turn may propose the id found before
    llm.script = [
        reply(tool("propose_changes", "b", summary="s", ops=ops)),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "add it"))
    assert "proposal" in [e for e, _ in events]
