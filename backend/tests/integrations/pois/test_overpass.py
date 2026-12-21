from collections.abc import Callable

import httpx
import pytest

from rumbo.integrations.pois import (
    OverpassClient,
    PoiCategory,
    PoiError,
    PoiRateLimitedError,
    PoiServices,
    PoiTimeoutError,
)


def _client(handler: object, **kw: object) -> OverpassClient:
    return OverpassClient(
        "https://overpass.test/api/interpreter",
        transport=httpx.MockTransport(handler),  # type: ignore[arg-type]
        **kw,  # type: ignore[arg-type]
    )


def _ok(
    elements: list[dict[str, object]], seen: list[httpx.Request] | None = None
) -> Callable[[httpx.Request], httpx.Response]:
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return httpx.Response(200, json={"elements": elements})

    return handler


def _query(request: httpx.Request) -> str:
    from urllib.parse import parse_qs

    return parse_qs(request.content.decode())["data"][0]


CAMP = {
    "type": "node",
    "id": 1,
    "lat": 38.7,
    "lon": -9.1,
    "tags": {"tourism": "camp_site", "name": "Camping Sol", "opening_hours": "Mo-Su 08:00-20:00"},
}


async def test_around_query_shape_per_category() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok([], seen))
    await c.search_around((-9.1, 38.7), 5000, [PoiCategory.CAMPSITE, PoiCategory.FUEL])
    q = _query(seen[0])
    assert seen[0].method == "POST"
    assert "[out:json]" in q
    assert 'nw["tourism"="camp_site"](around:5000,38.7,-9.1);' in q
    assert "caravan_site" not in q
    assert '"amenity"="fuel"' in q
    assert "charging_station" not in q
    assert "(around:5000,38.7,-9.1)" in q
    assert "out center" in q


@pytest.mark.parametrize(
    ("category", "needle"),
    [
        (PoiCategory.CHARGING, "charging_station"),
        (PoiCategory.HOSTEL, "hostel"),
        (PoiCategory.HOTEL, "^(hotel|motel)$"),
        (PoiCategory.GUEST_HOUSE, "guest_house"),
    ],
)
async def test_other_category_queries(category: PoiCategory, needle: str) -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_around((0, 0), 1000, [category])
    assert needle in _query(seen[0])


async def test_user_agent_header_is_descriptive() -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_around((0, 0), 1000, [PoiCategory.FUEL])
    assert "Rumbo" in seen[0].headers["user-agent"]


async def test_corridor_query_uses_polyline_and_samples_long_lines() -> None:
    seen: list[httpx.Request] = []
    line = [(-9.0 + i * 0.001, 38.0 + i * 0.001) for i in range(2000)]
    await _client(_ok([], seen)).search_along(line, 2000, [PoiCategory.CAMPSITE])
    q = _query(seen[0])
    assert "(around:2000," in q
    coords = q.split("(around:2000,")[1].split(")")[0].split(",")
    assert len(coords) % 2 == 0
    assert 4 <= len(coords) // 2 <= 100
    assert coords[:2] == ["38.0", "-9.0"]  # lat, lon order; first point kept
    assert [float(c) for c in coords[-2:]] == pytest.approx([39.999, -7.001])  # last point kept


async def test_corridor_needs_two_points() -> None:
    with pytest.raises(ValueError):
        await _client(_ok([])).search_along([(0, 0)], 1000, [PoiCategory.FUEL])


async def test_parses_nodes_and_ways_with_center() -> None:
    way = {
        "type": "way",
        "id": 22,
        "center": {"lat": 40.0, "lon": -3.0},
        "tags": {"amenity": "fuel", "brand": "Repsol"},
    }
    charger = {
        "type": "node",
        "id": 3,
        "lat": 41.0,
        "lon": -4.0,
        "tags": {
            "amenity": "charging_station",
            "name": "Fast",
            "capacity": "4",
            "socket:type2": "2",
            "socket:chademo": "1",
        },
    }
    res = await _client(_ok([CAMP, way, charger])).search_around((0, 0), 1000, list(PoiCategory))
    camp, fuel, ev = res
    assert (camp.osm_id, camp.name, camp.category) == (
        "node/1",
        "Camping Sol",
        PoiCategory.CAMPSITE,
    )
    assert (camp.longitude, camp.latitude) == (-9.1, 38.7)
    assert camp.opening_hours == "Mo-Su 08:00-20:00"
    assert (fuel.osm_id, fuel.name, fuel.category) == ("way/22", "Repsol", PoiCategory.FUEL)
    assert (fuel.longitude, fuel.latitude) == (-3.0, 40.0)
    assert fuel.opening_hours is None
    assert ev.category == PoiCategory.CHARGING
    assert ev.details == {"capacity": "4", "socket:type2": "2", "socket:chademo": "1"}


async def test_malformed_elements_are_skipped() -> None:
    bad: list[object] = [
        "nope",
        {"type": "node", "id": 5, "tags": {"amenity": "fuel"}},  # no coords
        {"type": "node", "id": 6, "lat": 999, "lon": 0, "tags": {"amenity": "fuel"}},
        {"type": "node", "id": 7, "lat": 1, "lon": 1, "tags": {"shop": "bakery"}},  # no category
        {"type": "node", "id": 8, "lat": 1, "lon": 1, "tags": "x"},
        {"type": "relation", "id": 9, "lat": 1, "lon": 1, "tags": {"amenity": "fuel"}},
        {"type": "node", "lat": 1, "lon": 1, "tags": {"amenity": "fuel"}},  # no id
    ]
    res = await _client(_ok([*bad, CAMP])).search_around((0, 0), 1000, list(PoiCategory))  # type: ignore[list-item]
    assert [r.osm_id for r in res] == ["node/1"]


async def test_results_are_capped() -> None:
    els = [
        {"type": "node", "id": i, "lat": 1, "lon": 1, "tags": {"amenity": "fuel"}}
        for i in range(1, 60)
    ]
    seen: list[httpx.Request] = []
    res = await _client(_ok(els, seen)).search_around((0, 0), 1000, [PoiCategory.FUEL], limit=10)
    assert len(res) == 10
    assert "out center 10" in _query(seen[0])


async def test_default_cap_applies() -> None:
    els = [
        {"type": "node", "id": i, "lat": 1, "lon": 1, "tags": {"amenity": "fuel"}}
        for i in range(1, 500)
    ]
    res = await _client(_ok(els)).search_around((0, 0), 1000, [PoiCategory.FUEL])
    assert len(res) == 100


async def test_429_is_rate_limited_error() -> None:
    c = _client(lambda r: httpx.Response(429, headers={"Retry-After": "7"}))
    with pytest.raises(PoiRateLimitedError) as exc:
        await c.search_around((0, 0), 1000, [PoiCategory.FUEL])
    assert exc.value.retry_after == 7


async def test_timeouts_are_typed() -> None:
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(PoiTimeoutError):
        await _client(boom).search_around((0, 0), 1000, [PoiCategory.FUEL])
    # Overpass answers 504 when the server-side query times out.
    with pytest.raises(PoiTimeoutError):
        await _client(lambda r: httpx.Response(504)).search_around((0, 0), 1000, [PoiCategory.FUEL])


async def test_other_failures_are_poi_errors() -> None:
    for handler in (
        lambda r: httpx.Response(500),
        lambda r: httpx.Response(200, text="<html>"),
        lambda r: httpx.Response(200, json={"elements": "x"}),
        lambda r: httpx.Response(200, json={"remark": "runtime error"}),
    ):
        with pytest.raises(PoiError):
            await _client(handler).search_around((0, 0), 1000, [PoiCategory.FUEL])


async def test_empty_categories_make_no_request() -> None:
    seen: list[httpx.Request] = []
    assert await _client(_ok([], seen)).search_around((0, 0), 1000, []) == []
    assert seen == []


async def test_non_ascii_retry_after_is_ignored() -> None:
    c = _client(lambda r: httpx.Response(429, headers=[(b"Retry-After", "²".encode())]))
    with pytest.raises(PoiRateLimitedError) as exc:
        await c.search_around((0, 0), 1000, [PoiCategory.FUEL])
    assert exc.value.retry_after is None


async def test_huge_retry_after_digits_are_ignored() -> None:
    # 5000 ASCII digits pass isdigit() but exceed Python's int-string limit.
    huge = "9" * 5000
    c = _client(lambda r: httpx.Response(429, headers={"Retry-After": huge}))
    with pytest.raises(PoiRateLimitedError) as exc:
        await c.search_around((0, 0), 1000, [PoiCategory.FUEL])
    assert exc.value.retry_after is None


async def test_string_radius_and_coords_are_coerced() -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_around(
        ("-9.5", "38.5"),  # type: ignore[arg-type]
        "3000",  # type: ignore[arg-type]
        [PoiCategory.FUEL],
    )
    assert "(around:3000,38.5,-9.5)" in _query(seen[0])


@pytest.mark.parametrize(
    ("point", "radius"),
    [
        ((float("nan"), 1.0), 1000),
        ((1.0, float("inf")), 1000),
        ((200.0, 1.0), 1000),
        ((1.0, 95.0), 1000),
        ((1.0, 1.0), 0),
        ((1.0, 1.0), 50001),
        ((1.0, 1.0), "1000);out;("),
    ],
)
async def test_invalid_around_input_rejected_without_request(
    point: tuple[float, float], radius: int
) -> None:
    seen: list[httpx.Request] = []
    with pytest.raises(ValueError):
        await _client(_ok([], seen)).search_around(point, radius, [PoiCategory.FUEL])
    assert seen == []


async def test_invalid_corridor_input_rejected_without_request() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok([], seen))
    with pytest.raises(ValueError):
        await c.search_along([(0, 0), (float("nan"), 1)], 1000, [PoiCategory.FUEL])
    with pytest.raises(ValueError):
        await c.search_along([(0, 0), (1, 1)], 99999, [PoiCategory.FUEL])
    assert seen == []


async def test_remark_with_partial_elements_is_not_returned() -> None:
    def timed_out(r: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, json={"elements": [CAMP], "remark": "runtime error: Query timed out"}
        )

    def other(r: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, json={"elements": [CAMP], "remark": "runtime error: Query ran out of memory"}
        )

    with pytest.raises(PoiTimeoutError):
        await _client(timed_out).search_around((0, 0), 1000, [PoiCategory.FUEL])
    with pytest.raises(PoiError) as exc:
        await _client(other).search_around((0, 0), 1000, [PoiCategory.FUEL])
    assert not isinstance(exc.value, PoiTimeoutError)


async def test_query_uses_nodes_and_ways_not_relations() -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_around((0, 0), 1000, [PoiCategory.FUEL])
    q = _query(seen[0])
    assert "nw[" in q
    assert "nwr" not in q


def _fuel(i: int) -> dict[str, object]:
    return {"type": "node", "id": i, "lat": 1, "lon": 1, "tags": {"amenity": "fuel"}}


async def test_truncated_when_raw_count_hits_cap_even_with_malformed_elements() -> None:
    els: list[dict[str, object]] = [_fuel(1), _fuel(2), {"type": "node", "id": 3}]  # 3rd malformed
    res = await _client(_ok(els)).search_around((0, 0), 1000, [PoiCategory.FUEL], limit=3)
    assert len(res) == 2
    assert res.truncated is True  # type: ignore[attr-defined]


async def test_not_truncated_below_cap() -> None:
    res = await _client(_ok([_fuel(1), _fuel(2)])).search_around(
        (0, 0), 1000, [PoiCategory.FUEL], limit=3
    )
    assert res.truncated is False  # type: ignore[attr-defined]


async def test_addr_country_tag_is_passed_through_normalized() -> None:
    node = {**CAMP, "tags": {**CAMP["tags"], "addr:country": "fr"}}  # type: ignore[dict-item]
    bad = {**CAMP, "id": 2, "tags": {**CAMP["tags"], "addr:country": "France"}}  # type: ignore[dict-item]
    none = {**CAMP, "id": 3}
    out = await _client(_ok([node, bad, none])).search_around(
        (-9.1, 38.7), 5000, [PoiCategory.CAMPSITE]
    )
    assert [r.country_code for r in out] == ["FR", None, None]


@pytest.mark.parametrize(
    ("category", "needles"),
    [
        (
            PoiCategory.SIGHT,
            [
                '["tourism"~"^(attraction|viewpoint)$"]',
                '["historic"~"^(monument|memorial|castle|ruins|archaeological_site)$"]',
                '["tourism"~"^(zoo|aquarium|theme_park)$"]',
            ],
        ),
        (PoiCategory.MUSEUM, ['["tourism"~"^(museum|gallery)$"]']),
        (PoiCategory.FOOD, ['["amenity"~"^(restaurant|fast_food)$"]']),
        (PoiCategory.CAFE, ['["amenity"="cafe"]']),
        (PoiCategory.BAR, ['["amenity"~"^(bar|pub)$"]']),
        (PoiCategory.PARK, ['["leisure"~"^(park|garden)$"]']),
    ],
)
async def test_city_category_selectors(category: PoiCategory, needles: list[str]) -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_around((0, 0), 1000, [category])
    q = _query(seen[0])
    for needle in needles:
        assert f"nw{needle}(around:1000,0.0,0.0);" in q


@pytest.mark.parametrize(
    ("tags", "category"),
    [
        ({"tourism": "viewpoint"}, PoiCategory.SIGHT),
        ({"tourism": "attraction"}, PoiCategory.SIGHT),
        ({"tourism": "zoo"}, PoiCategory.SIGHT),
        ({"tourism": "aquarium"}, PoiCategory.SIGHT),
        ({"tourism": "theme_park"}, PoiCategory.SIGHT),
        ({"historic": "castle"}, PoiCategory.SIGHT),
        ({"historic": "archaeological_site"}, PoiCategory.SIGHT),
        ({"tourism": "museum"}, PoiCategory.MUSEUM),
        ({"tourism": "gallery"}, PoiCategory.MUSEUM),
        ({"amenity": "restaurant"}, PoiCategory.FOOD),
        ({"amenity": "fast_food"}, PoiCategory.FOOD),
        ({"amenity": "cafe"}, PoiCategory.CAFE),
        ({"amenity": "pub"}, PoiCategory.BAR),
        ({"amenity": "bar"}, PoiCategory.BAR),
        ({"leisure": "garden"}, PoiCategory.PARK),
        ({"leisure": "park"}, PoiCategory.PARK),
    ],
)
async def test_city_elements_are_categorised(tags: dict[str, str], category: PoiCategory) -> None:
    element = {"type": "node", "id": 5, "lat": 1, "lon": 2, "tags": {**tags, "name": "Somewhere"}}
    out = await _client(_ok([element])).search_around((0, 0), 1000, [category])
    assert [(r.osm_id, r.name, r.category) for r in out] == [("node/5", "Somewhere", category)]


async def test_unnamed_city_features_are_dropped_but_old_categories_keep_fallbacks() -> None:
    elements = [
        {"type": "node", "id": 1, "lat": 1, "lon": 2, "tags": {"tourism": "museum"}},
        {"type": "node", "id": 2, "lat": 1, "lon": 2, "tags": {"leisure": "park", "name": " "}},
        {"type": "node", "id": 3, "lat": 1, "lon": 2, "tags": {"amenity": "fuel"}},
    ]
    out = await _client(_ok(elements)).search_around((0, 0), 1000, list(PoiCategory))
    assert [(r.osm_id, r.name) for r in out] == [("node/3", None)]


async def test_bbox_query_uses_south_west_north_east_filter() -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_bbox((-9.23, 38.69, -9.09, 38.8), [PoiCategory.SIGHT])
    q = _query(seen[0])
    assert "(38.69,-9.23,38.8,-9.09)" in q
    assert "around" not in q


@pytest.mark.parametrize(
    "bbox", [(0, 0, 0, 1), (5, 0, 1, 1), (0, 0, 181, 1), (0, 0, float("nan"), 1), (0, 91, 1, 92)]
)
async def test_bbox_rejects_invalid_boxes(bbox: tuple[float, float, float, float]) -> None:
    seen: list[httpx.Request] = []
    with pytest.raises(ValueError):
        await _client(_ok([], seen)).search_bbox(bbox, [PoiCategory.SIGHT])
    assert seen == []


async def test_lodging_name_query_escapes_regex_and_filters_by_tourism() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok([], seen))
    await c.search_lodging_by_name("a&o (x)", (13.4, 52.5), 5000)
    q = _query(seen[0])
    assert '["name"~"a&o \\\\(x\\\\)",i]' in q
    assert "(around:5000,52.5,13.4)" in q
    for value in ("hotel", "hostel", "guest_house", "motel", "apartment", "camp_site"):
        assert value in q
    assert "caravan_site" in q and "alpine_hut" in q
    assert "[timeout:25]" in q and "out center" in q


@pytest.mark.parametrize("name", ['a"b', "a\\b", ".*", "x]|(", 'x");out;(', "a\nb"])
async def test_lodging_name_cannot_break_out_of_the_string(name: str) -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_lodging_by_name(name, (0, 0), 1000)
    q = _query(seen[0])
    assert q.count(");out;(") == 0
    assert "\n" not in q.split('["name"~"', 1)[1].split('",i]', 1)[0]
    # every regex metacharacter and quote in the name is preceded by a backslash
    body = q.split('["name"~"', 1)[1].split('",i]', 1)[0]
    assert ".*" not in body.replace("\\.\\*", "")


async def test_lodging_blank_name_and_bad_radius_rejected() -> None:
    c = _client(_ok([]))
    with pytest.raises(ValueError, match="name"):
        await c.search_lodging_by_name("  ", (0, 0), 1000)
    with pytest.raises(ValueError, match="radius"):
        await c.search_lodging_by_name("x", (0, 0), 10**9)


async def test_lodging_results_parsed_and_capped() -> None:
    hotel = {
        "type": "way",
        "id": 9,
        "center": {"lat": 52.5, "lon": 13.4},
        "tags": {"tourism": "hotel", "name": "A&O Berlin", "addr:country": "de"},
    }
    other = {"type": "node", "id": 1, "lat": 1, "lon": 1, "tags": {"amenity": "cafe", "name": "x"}}
    unnamed = {"type": "node", "id": 2, "lat": 1, "lon": 1, "tags": {"tourism": "hotel"}}
    seen: list[httpx.Request] = []
    results = await _client(_ok([hotel, other, unnamed], seen)).search_lodging_by_name(
        "a&o", (13.4, 52.5), 5000, limit=3
    )
    assert [(r.osm_id, r.name, r.tourism, r.country_code) for r in results] == [
        ("way/9", "A&O Berlin", "hotel", "DE")
    ]
    assert "out center 3;" in _query(seen[0])


async def test_lodging_errors_map_like_other_searches() -> None:
    with pytest.raises(PoiRateLimitedError):
        await _client(lambda r: httpx.Response(429)).search_lodging_by_name("x", (0, 0), 1000)
    with pytest.raises(PoiError):
        await _client(lambda r: httpx.Response(500)).search_lodging_by_name("x", (0, 0), 1000)


def _name_body(q: str) -> str:
    return q.split('["name"~"', 1)[1].split('",i]', 1)[0]


@pytest.mark.parametrize(
    ("name", "sent"),
    [
        ("a\\", 'a\\\\\\\\"'.rstrip('"')),  # a + four backslashes
        ("a\\b", "a\\\\\\\\b"),
        ('a"b', 'a\\"b'),
        ("a&o (x)", "a&o \\\\(x\\\\)"),
    ],
)
async def test_lodging_name_escaping_is_exact(name: str, sent: str) -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_lodging_by_name(name, (0, 0), 1000)
    q = _query(seen[0])
    assert _name_body(q) == sent
    if name == "a\\":
        assert f'["name"~"a{chr(92) * 4}",i]' in q


@pytest.mark.parametrize("name", ["a\\", 'a"', '\\"', "\\\\", 'x\\"y\\', "(\\)"])
async def test_lodging_name_body_is_a_well_formed_ql_string(name: str) -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_lodging_by_name(name, (0, 0), 1000)
    body = _name_body(_query(seen[0]))
    i = 0
    while i < len(body):
        assert body[i] != '"', "unescaped quote"
        i += 2 if body[i] == "\\" else 1
    assert i == len(body), "trailing backslash escapes the closing quote"


async def test_overnight_parking_and_dump_station_selectors() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok([], seen))
    await c.search_around((0, 0), 1000, [PoiCategory.OVERNIGHT_PARKING])
    await c.search_around((0, 0), 1000, [PoiCategory.DUMP_STATION])
    parking, dump = _query(seen[0]), _query(seen[1])
    assert 'nw["tourism"="caravan_site"](around:1000,0.0,0.0);' in parking
    assert "camp_site" not in parking
    for selector in (
        '["amenity"="sanitary_dump_station"]',
        '["amenity"="water_point"]',
        '["amenity"="drinking_water"]["caravans"="yes"]',
        '["amenity"="drinking_water"]["motorhome"="yes"]',
    ):
        assert f"nw{selector}(around:1000,0.0,0.0);" in dump
    # drinking_water is never selected on its own
    assert dump.count('"drinking_water"') == 2
    assert dump.count('"drinking_water"]["') == 2


@pytest.mark.parametrize(
    ("tags", "category"),
    [
        ({"tourism": "caravan_site"}, PoiCategory.OVERNIGHT_PARKING),
        ({"tourism": "camp_site"}, PoiCategory.CAMPSITE),
        ({"amenity": "sanitary_dump_station"}, PoiCategory.DUMP_STATION),
        ({"amenity": "water_point"}, PoiCategory.DUMP_STATION),
        ({"amenity": "drinking_water", "caravans": "yes"}, PoiCategory.DUMP_STATION),
        ({"amenity": "drinking_water", "motorhome": "yes"}, PoiCategory.DUMP_STATION),
    ],
)
async def test_camper_elements_are_categorised_and_unnamed_kept(
    tags: dict[str, str], category: PoiCategory
) -> None:
    element = {"type": "node", "id": 5, "lat": 1, "lon": 2, "tags": tags}
    out = await _client(_ok([element])).search_around((0, 0), 1000, [category])
    assert [(r.osm_id, r.name, r.category) for r in out] == [("node/5", None, category)]
    assert isinstance(out[0].services, PoiServices)


async def test_plain_drinking_water_is_not_a_poi() -> None:
    elements = [
        {"type": "node", "id": 1, "lat": 1, "lon": 2, "tags": {"amenity": "drinking_water"}},
        {
            "type": "node",
            "id": 2,
            "lat": 1,
            "lon": 2,
            "tags": {"amenity": "drinking_water", "caravans": "no"},
        },
    ]
    assert await _client(_ok(elements)).search_around((0, 0), 1000, list(PoiCategory)) == []


async def test_services_parsed_for_camper_categories_only_and_details_unchanged() -> None:
    camp = {
        **CAMP,
        "tags": {**CAMP["tags"], "power_supply": "yes", "capacity": "40", "maxstay": "3 nights"},
    }  # type: ignore[dict-item]
    parking = {
        "type": "way",
        "id": 7,
        "center": {"lat": 1, "lon": 2},
        "tags": {"tourism": "caravan_site", "drinking_water": "yes", "fee": "no"},
    }
    fuel = {**_fuel(3), "tags": {"amenity": "fuel", "power_supply": "yes"}}
    c, p, f = await _client(_ok([camp, parking, fuel])).search_around(
        (0, 0), 1000, list(PoiCategory)
    )
    assert c.services == PoiServices(power=True, max_stay="3 nights")
    assert c.details == {"capacity": "40"}
    assert p.services == PoiServices(water=True, fee=False)
    assert p.details == {}
    assert f.services is None


# --- emission zones -------------------------------------------------------------------

_BBOX = (13.0, 52.3, 13.8, 52.7)


def _geom(*pts: tuple[float, float]) -> list[dict[str, float]]:
    return [{"lat": lat, "lon": lon} for lon, lat in pts]


_SQUARE = _geom((13.3, 52.4), (13.5, 52.4), (13.5, 52.6), (13.3, 52.6), (13.3, 52.4))
_HOLE = _geom((13.38, 52.48), (13.42, 52.48), (13.42, 52.52), (13.38, 52.48))


def _zone_way(**tags: str) -> dict[str, object]:
    return {
        "type": "way",
        "id": 7,
        "tags": {"boundary": "low_emission_zone", **tags},
        "geometry": _SQUARE,
    }


def _zone_relation(**tags: str) -> dict[str, object]:
    return {
        "type": "relation",
        "id": 9,
        "tags": {"boundary": "low_emission_zone", "name": "Umweltzone Berlin", **tags},
        "members": [
            {"type": "way", "ref": 1, "role": "outer", "geometry": _SQUARE},
            {"type": "way", "ref": 2, "role": "inner", "geometry": _HOLE},
            {"type": "node", "ref": 3, "role": "admin_centre", "lat": 1, "lon": 1},
        ],
    }


async def test_emission_zone_query_has_both_selectors_and_out_geom() -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_emission_zones(_BBOX)
    q = _query(seen[0])
    assert 'relation["boundary"="low_emission_zone"](52.3,13.0,52.7,13.8);' in q
    assert 'way["boundary"="low_emission_zone"](52.3,13.0,52.7,13.8);' in q
    assert '"boundary"="limited_traffic"' in q
    assert "out geom" in q
    assert "out center" not in q


async def test_emission_zone_way_and_relation_rings_with_roles() -> None:
    zones = await _client(_ok([_zone_way(name="Zone A"), _zone_relation()])).search_emission_zones(
        _BBOX
    )
    way, rel = zones
    assert (way.osm_ref, way.kind, way.name) == ("way/7", "low_emission_zone", "Zone A")
    assert [(r.role, len(r.points)) for r in way.rings] == [("outer", 5)]
    assert way.rings[0].points[0] == (13.3, 52.4)
    assert rel.osm_ref == "relation/9"
    assert [(r.role, len(r.points)) for r in rel.rings] == [("outer", 5), ("inner", 4)]


async def test_limited_traffic_needs_an_emission_tag() -> None:
    plain = {**_zone_way(), "id": 1, "tags": {"boundary": "limited_traffic"}}
    flagged = {
        **_zone_way(),
        "id": 2,
        "tags": {"boundary": "limited_traffic", "low_emission_zone": "yes"},
    }
    keyed = {
        **_zone_way(),
        "id": 3,
        "tags": {"boundary": "limited_traffic", "emission_class": "euro4"},
    }
    zones = await _client(_ok([plain, flagged, keyed])).search_emission_zones(_BBOX)
    assert [z.osm_ref for z in zones] == ["way/2", "way/3"]
    assert zones[0].kind == "limited_traffic"


def test_is_emission_zone_predicate() -> None:
    from rumbo.integrations.pois.overpass import _is_emission_zone

    assert _is_emission_zone({"boundary": "low_emission_zone"})
    assert _is_emission_zone({"boundary": "limited_traffic", "low_emission_zone": "yes"})
    assert _is_emission_zone({"boundary": "limited_traffic", "emission_standard": "euro5"})
    assert not _is_emission_zone({"boundary": "limited_traffic"})
    assert not _is_emission_zone({"boundary": "administrative", "low_emission_zone": "yes"})
    assert not _is_emission_zone({})


@pytest.mark.parametrize(
    "website",
    ["javascript:alert(1)", "ftp://x.test/", "https://x.test/" + "a" * 500, "data:text/html,x"],
)
async def test_emission_zone_unsafe_website_becomes_none(website: str) -> None:
    zones = await _client(_ok([_zone_way(website=website)])).search_emission_zones(_BBOX)
    assert zones[0].website is None


async def test_emission_zone_website_and_name_limits() -> None:
    ok = _zone_way(website="https://umwelt.test/lez", name="n" * 300)
    zone = (await _client(_ok([ok])).search_emission_zones(_BBOX))[0]
    assert zone.website == "https://umwelt.test/lez"
    assert zone.name is not None
    assert len(zone.name) == 200


async def test_emission_zone_name_loses_bidi_and_invisible_characters() -> None:
    way = _zone_way(name="\u202eZone\u200b A\u202c")
    zone = (await _client(_ok([way])).search_emission_zones(_BBOX))[0]
    assert zone.name == "Zone A"


async def test_emission_zone_name_only_invisible_characters_becomes_none() -> None:
    zone = (await _client(_ok([_zone_way(name="\u202e\u200b")])).search_emission_zones(_BBOX))[0]
    assert zone.name is None


async def test_emission_zone_malformed_and_geometry_less_elements_are_dropped() -> None:
    no_geom = {"type": "way", "id": 1, "tags": {"boundary": "low_emission_zone"}}
    bad_points = {**_zone_way(), "id": 2, "geometry": [{"lat": "x", "lon": 1}]}
    one_point = {**_zone_way(), "id": 3, "geometry": _geom((1, 1))}
    out_of_range = {**_zone_way(), "id": 4, "geometry": _geom((500, 1), (2, 2))}
    no_outer = {**_zone_relation(), "id": 5, "members": [_zone_relation()["members"][1]]}  # type: ignore[index]
    no_members = {"type": "relation", "id": 6, "tags": {"boundary": "low_emission_zone"}}
    node = {"type": "node", "id": 8, "tags": {"boundary": "low_emission_zone"}, "lat": 1, "lon": 1}
    junk: list[object] = ["x", None, 3, {"type": "way"}, {"type": "way", "id": "z", "tags": {}}]
    elements = [no_geom, bad_points, one_point, out_of_range, no_outer, no_members, node, *junk]
    ok = _zone_way()
    zones = await _client(_ok([*elements, ok])).search_emission_zones(_BBOX)  # type: ignore[list-item]
    assert [z.osm_ref for z in zones] == ["way/7"]


async def test_emission_zone_errors_map_like_other_searches() -> None:
    with pytest.raises(PoiRateLimitedError) as exc:
        await _client(
            lambda r: httpx.Response(429, headers={"Retry-After": "11"})
        ).search_emission_zones(_BBOX)
    assert exc.value.retry_after == 11

    def slow(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(PoiTimeoutError):
        await _client(slow).search_emission_zones(_BBOX)
    with pytest.raises(PoiError):
        await _client(lambda r: httpx.Response(500)).search_emission_zones(_BBOX)


async def test_emission_zone_invalid_bbox_rejected_without_request() -> None:
    seen: list[httpx.Request] = []
    with pytest.raises(ValueError):
        await _client(_ok([], seen)).search_emission_zones((1, 1, 1, 1))
    assert not seen


async def test_emission_zone_oversized_ring_or_zone_is_dropped() -> None:
    from rumbo.integrations.pois.overpass import MAX_ZONE_POINTS

    big = _geom(*[(13.0 + i * 1e-6, 52.4) for i in range(MAX_ZONE_POINTS + 1)])
    ring_too_big = {**_zone_way(), "id": 1, "geometry": big}
    half = _geom(*[(13.0 + i * 1e-6, 52.4) for i in range(MAX_ZONE_POINTS // 2 + 1)])
    total_too_big = {
        "type": "relation",
        "id": 2,
        "tags": {"boundary": "low_emission_zone"},
        "members": [
            {"type": "way", "role": "outer", "geometry": half},
            {"type": "way", "role": "inner", "geometry": half},
        ],
    }
    zones = await _client(_ok([ring_too_big, total_too_big, _zone_way()])).search_emission_zones(
        _BBOX
    )
    assert [z.osm_ref for z in zones] == ["way/7"]


async def test_emission_zones_are_capped_without_parsing_the_rest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from rumbo.integrations.pois import overpass

    calls = 0
    real = overpass._parse_emission_zone

    def counting(element: object) -> object:
        nonlocal calls
        calls += 1
        return real(element)

    monkeypatch.setattr(overpass, "_parse_emission_zone", counting)
    elements = [{**_zone_way(), "id": i} for i in range(1, 301)]
    zones = await _client(_ok(elements)).search_emission_zones(_BBOX)
    assert len(zones) == 200
    assert calls == 200


@pytest.mark.parametrize("bbox", [(-180, -90, 180, 90), (0, 0, 2.5, 1), (0, 0, 1, 2.5)])
async def test_emission_zone_world_sized_bbox_rejected_without_request(
    bbox: tuple[float, float, float, float],
) -> None:
    seen: list[httpx.Request] = []
    with pytest.raises(ValueError):
        await _client(_ok([], seen)).search_emission_zones(bbox)
    assert not seen


async def test_emission_zone_two_degree_bbox_is_allowed() -> None:
    assert await _client(_ok([])).search_emission_zones((10, 50, 12, 52)) == []


async def test_emission_zone_contact_website_fallback() -> None:
    zone = _zone_way(**{"contact:website": "https://contact.test/lez"})
    assert (await _client(_ok([zone])).search_emission_zones(_BBOX))[0].website == (
        "https://contact.test/lez"
    )


async def test_limited_traffic_emission_tag_no_is_dropped() -> None:
    off = {
        **_zone_way(),
        "id": 4,
        "tags": {"boundary": "limited_traffic", "low_emission_zone": "no"},
    }
    off_key = {**off, "id": 5, "tags": {"boundary": "limited_traffic", "emission_class": "no"}}
    assert await _client(_ok([off, off_key])).search_emission_zones(_BBOX) == []


async def test_emission_zone_overflowing_numbers_drop_only_that_element() -> None:
    import json

    huge = "9" * 400
    ring = json.dumps(_SQUARE)
    body = (
        '{"elements":['
        '{"type":"way","id":1e999,"tags":{"boundary":"low_emission_zone"},"geometry":' + ring + "},"
        '{"type":"way","id":2,"tags":{"boundary":"low_emission_zone"},'
        '"geometry":[{"lat":1,"lon":' + huge + '},{"lat":2,"lon":2}]},'
        '{"type":"way","id":7,"tags":{"boundary":"low_emission_zone"},"geometry":' + ring + "}"
        "]}"
    )
    c = _client(lambda r: httpx.Response(200, content=body.encode()))
    zones = await c.search_emission_zones(_BBOX)
    assert [z.osm_ref for z in zones] == ["way/7"]


@pytest.mark.parametrize("tourism", ["hotel", "motel"])
async def test_hotels_and_motels_are_categorised_as_hotel(tourism: str) -> None:
    element = {
        "type": "node",
        "id": 6,
        "lat": 1,
        "lon": 2,
        "tags": {"tourism": tourism, "name": "Casa"},
    }
    out = await _client(_ok([element])).search_around((0, 0), 1000, [PoiCategory.HOTEL])
    assert [(r.osm_id, r.name, r.category) for r in out] == [("node/6", "Casa", PoiCategory.HOTEL)]
    assert out[0].services is None


# --- indoor set (rumbo-b1m.1) ---------------------------------------------------------------


def _el(i: int, **tags: str) -> dict[str, object]:
    return {"type": "node", "id": i, "lat": 1.5, "lon": 2.5, "tags": tags}


_INDOOR_SAMPLES: list[tuple[dict[str, str], PoiCategory]] = [
    ({"tourism": "museum"}, PoiCategory.MUSEUM),
    ({"tourism": "gallery"}, PoiCategory.MUSEUM),
    ({"tourism": "aquarium"}, PoiCategory.AQUARIUM),
    ({"leisure": "swimming_pool", "indoor": "yes"}, PoiCategory.INDOOR_POOL),
    ({"leisure": "swimming_pool", "covered": "yes"}, PoiCategory.INDOOR_POOL),
    ({"leisure": "sports_centre", "sport": "swimming", "indoor": "yes"}, PoiCategory.INDOOR_POOL),
    ({"leisure": "water_park", "sport": "swimming", "covered": "yes"}, PoiCategory.INDOOR_POOL),
    ({"amenity": "public_bath", "bath:type": "thermal"}, PoiCategory.THERMAL_BATH),
    ({"amenity": "cinema"}, PoiCategory.CINEMA),
    ({"leisure": "sports_centre", "sport": "climbing"}, PoiCategory.CLIMBING_HALL),
    ({"leisure": "sports_centre", "sport": "bouldering;climbing"}, PoiCategory.CLIMBING_HALL),
    ({"shop": "mall"}, PoiCategory.MALL),
    ({"amenity": "marketplace", "covered": "yes"}, PoiCategory.COVERED_MARKET),
    ({"amenity": "marketplace", "building": "yes"}, PoiCategory.COVERED_MARKET),
    ({"amenity": "library"}, PoiCategory.LIBRARY),
]


@pytest.mark.parametrize(("tags", "expected"), _INDOOR_SAMPLES)
async def test_indoor_elements_map_to_their_indoor_category(
    tags: dict[str, str], expected: PoiCategory
) -> None:
    el = _el(
        1, name="Somewhere", opening_hours="Mo-Su 10:00-18:00", **{"addr:country": "pt"}, **tags
    )
    out = await _client(_ok([el])).search_indoor((2.5, 1.5), 3000)
    assert [(r.osm_id, r.name, r.category) for r in out] == [("node/1", "Somewhere", expected)]
    assert out[0].opening_hours == "Mo-Su 10:00-18:00"
    assert out[0].country_code == "PT"


@pytest.mark.parametrize(
    "tags",
    [
        {"leisure": "swimming_pool"},  # outdoor pool: no indoor/covered tag
        {"leisure": "swimming_pool", "indoor": "no"},
        {"leisure": "sports_centre", "sport": "swimming"},
        {"amenity": "marketplace"},  # uncovered market
        {"amenity": "marketplace", "building": "no"},
        {"amenity": "public_bath"},  # not thermal
        {"tourism": "viewpoint"},
        {"leisure": "park"},
        {"tourism": "attraction"},
    ],
)
async def test_indoor_drops_outdoor_and_unrelated_elements(tags: dict[str, str]) -> None:
    out = await _client(_ok([_el(1, name="X", **tags)])).search_indoor((0, 0), 1000)
    assert list(out) == []


async def test_indoor_drops_unnamed_features() -> None:
    els = [
        _el(1, tourism="museum"),
        _el(2, amenity="cinema", name="  "),
        _el(3, amenity="cinema", name="Ok"),
    ]
    out = await _client(_ok(els)).search_indoor((0, 0), 1000)
    assert [r.osm_id for r in out] == ["node/3"]


async def test_indoor_search_sends_one_request_with_every_indoor_selector() -> None:
    seen: list[httpx.Request] = []
    await _client(_ok([], seen)).search_indoor((-9.1, 38.7), 4000, limit=40)
    assert len(seen) == 1
    q = _query(seen[0])
    assert "(around:4000,38.7,-9.1)" in q
    assert q.endswith("out center 40;")
    for needle in (
        '"tourism"~"^(museum|gallery)$"',
        '"tourism"="aquarium"',
        '"leisure"="swimming_pool"',
        '"amenity"="public_bath"',
        '"bath:type"="thermal"',
        '"amenity"="cinema"',
        '"sport"~"climbing"',
        '"shop"="mall"',
        '"amenity"="marketplace"',
        '"amenity"="library"',
    ):
        assert needle in q
    for outdoor in ("viewpoint", "attraction", "(park|garden)", "camp_site", "fuel"):
        assert outdoor not in q


async def test_search_indoor_validates_radius_and_point() -> None:
    c = _client(_ok([]))
    with pytest.raises(ValueError):
        await c.search_indoor((0, 0), 0)
    with pytest.raises(ValueError):
        await c.search_indoor((500, 0), 1000)


async def test_indoor_cap_and_truncated_like_search_around() -> None:
    els = [_el(i, amenity="cinema", name=f"C{i}") for i in range(1, 4)]
    res = await _client(_ok(els)).search_indoor((0, 0), 1000, limit=3)
    assert len(res) == 3
    assert res.truncated is True  # type: ignore[attr-defined]
    res = await _client(_ok(els[:2])).search_indoor((0, 0), 1000, limit=3)
    assert res.truncated is False  # type: ignore[attr-defined]
    many = [_el(i, amenity="cinema", name=f"C{i}") for i in range(300)]
    assert len(await _client(_ok(many)).search_indoor((0, 0), 1000, limit=5000)) == 200


async def test_indoor_malformed_elements_are_skipped() -> None:
    els = [
        {"type": "node", "id": 1},
        {"type": "relation", "id": 2, "tags": {"amenity": "cinema", "name": "R"}},
        _el(3, amenity="cinema", name="Ok"),
    ]
    out = await _client(_ok(els)).search_indoor((0, 0), 1000)  # type: ignore[arg-type]
    assert [r.osm_id for r in out] == ["node/3"]


async def test_indoor_errors_map_like_search_around() -> None:
    with pytest.raises(PoiRateLimitedError) as exc:
        await _client(lambda r: httpx.Response(429, headers={"Retry-After": "7"})).search_indoor(
            (0, 0), 1000
        )
    assert exc.value.retry_after == 7

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(PoiTimeoutError):
        await _client(boom).search_indoor((0, 0), 1000)
    with pytest.raises(PoiTimeoutError):
        await _client(lambda r: httpx.Response(504)).search_indoor((0, 0), 1000)
    for handler in (
        lambda r: httpx.Response(500),
        lambda r: httpx.Response(200, text="<html>"),
        lambda r: httpx.Response(200, json={"elements": "x"}),
    ):
        with pytest.raises(PoiError):
            await _client(handler).search_indoor((0, 0), 1000)


async def test_indoor_search_takes_the_daily_cap() -> None:
    from rumbo.integrations.daily_cap import DailyCap
    from rumbo.integrations.pois import PoiDailyLimitError

    c = _client(_ok([]), daily_cap=DailyCap(1))
    await c.search_indoor((0, 0), 1000)
    with pytest.raises(PoiDailyLimitError):
        await c.search_indoor((0, 0), 1000)


async def test_existing_category_is_unchanged_by_the_indoor_set() -> None:
    els = [
        _el(1, tourism="aquarium", name="Oceanario"),
        _el(2, tourism="museum", name="Museu"),
        _el(3, leisure="park", name="Parque"),
        _el(4, amenity="cinema", name="Cinema"),
    ]
    out = await _client(_ok(els)).search_around(
        (0, 0), 1000, [PoiCategory.SIGHT, PoiCategory.MUSEUM, PoiCategory.PARK]
    )
    assert [(r.osm_id, r.category) for r in out] == [
        ("node/1", PoiCategory.SIGHT),
        ("node/2", PoiCategory.MUSEUM),
        ("node/3", PoiCategory.PARK),
    ]


async def test_search_around_ignores_indoor_only_categories() -> None:
    seen: list[httpx.Request] = []
    out = await _client(_ok([], seen)).search_around((0, 0), 1000, [PoiCategory.CINEMA])
    assert list(out) == [] and seen == []


async def test_hours_by_ids_is_one_union_query_for_mixed_ids() -> None:
    seen: list[httpx.Request] = []
    elements: list[dict[str, object]] = [
        {"type": "node", "id": 1, "tags": {"opening_hours": "Mo-Fr 09:00-17:00"}},
        {"type": "way", "id": 2, "tags": {"name": "x"}},
        {"type": "relation", "id": 3, "tags": {"opening_hours": "x" * 400}},
        {"type": "node", "id": 99, "tags": {"opening_hours": "unrequested"}},
    ]
    out = await _client(_ok(elements, seen)).hours_by_ids(["node/1", "way/2", "relation/3"])
    assert len(seen) == 1
    q = _query(seen[0])
    assert "node(id:1);" in q and "way(id:2);" in q and "rel(id:3);" in q
    assert out == {"node/1": "Mo-Fr 09:00-17:00", "way/2": None, "relation/3": "x" * 300}


@pytest.mark.parametrize(
    "bad",
    ["node/0", "node/1);out;(", "area/5", "node/-1", "node/01", "way/", "5", "node/" + "9" * 19],
)
async def test_hours_by_ids_rejects_bad_ids_before_any_request(bad: str) -> None:
    seen: list[httpx.Request] = []
    with pytest.raises(ValueError):
        await _client(_ok([], seen)).hours_by_ids(["node/1", bad])
    assert seen == []


async def test_hours_by_ids_limits_and_empty_input() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok([], seen))
    assert await c.hours_by_ids([]) == {}
    with pytest.raises(ValueError):
        await c.hours_by_ids([f"node/{i}" for i in range(1, 52)])
    assert seen == []
    await c.hours_by_ids([f"node/{i}" for i in range(1, 51)])
    assert len(seen) == 1


async def test_hours_by_ids_429_and_malformed_elements() -> None:
    limited = _client(lambda r: httpx.Response(429, headers={"Retry-After": "9"}))
    with pytest.raises(PoiRateLimitedError) as exc:
        await limited.hours_by_ids(["node/1"])
    assert exc.value.retry_after == 9
    junk: list[dict[str, object]] = [{"type": "node"}, {"type": "node", "id": "x", "tags": {}}]
    assert await _client(_ok(junk)).hours_by_ids(["node/1"]) == {}


async def test_hours_near_escapes_name_and_returns_nearest_first() -> None:
    seen: list[httpx.Request] = []
    elements: list[dict[str, object]] = [
        {"type": "node", "id": 1, "lat": 38.7003, "lon": -9.1, "tags": {"name": "Far"}},
        {
            "type": "way",
            "id": 2,
            "center": {"lat": 38.70001, "lon": -9.1},
            "tags": {"name": "Near", "opening_hours": "24/7"},
        },
        {"type": "node", "id": 3, "lat": 38.7, "lon": -9.1},
        {"type": "node", "id": 4, "lat": 38.7, "lon": -9.1, "tags": {"amenity": "x"}},
    ]
    out = await _client(_ok(elements, seen)).hours_near("a&o (x)", -9.1, 38.7)
    q = _query(seen[0])
    assert 'nwr["name"~"a&o \\\\(x\\\\)",i](around:50,38.7,-9.1);' in q
    assert [(c.osm_id, c.name, c.opening_hours) for c in out] == [
        ("way/2", "Near", "24/7"),
        ("node/1", "Far", None),
    ]
    assert out[0].distance_m < 5 < 30 < out[1].distance_m < 40


async def test_hours_near_rejects_bad_input_and_maps_429() -> None:
    seen: list[httpx.Request] = []
    c = _client(_ok([], seen))
    with pytest.raises(ValueError):
        await c.hours_near("  ", 0, 0)
    with pytest.raises(ValueError):
        await c.hours_near("x", 0, 0, radius_m=10**9)
    assert seen == []
    limited = _client(lambda r: httpx.Response(429, headers={"Retry-After": "3"}))
    with pytest.raises(PoiRateLimitedError) as exc:
        await limited.hours_near("x", 0, 0)
    assert exc.value.retry_after == 3
