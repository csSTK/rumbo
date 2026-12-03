import json
import logging
from typing import Any

import httpx
import pytest

from rumbo.integrations.routing import (
    OrsRouter,
    RoutedLeg,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    Unroutable,
    VehicleDimensions,
    simplify_line,
)

KEY = "super-secret-ors-key"
A = (-9.14, 38.72)
B = (-8.61, 41.15)


def _geojson(
    coords: list[list[float]], distance: float = 313400.4, duration: float = 11800.6
) -> dict[str, Any]:
    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"summary": {"distance": distance, "duration": duration}},
                "geometry": {"type": "LineString", "coordinates": coords},
            }
        ],
    }


def _router(transport: httpx.MockTransport) -> OrsRouter:
    return OrsRouter(KEY, transport=transport)


def _ok(body: object) -> httpx.MockTransport:
    return httpx.MockTransport(lambda r: httpx.Response(200, json=body))


async def test_route_returns_rounded_distance_duration_and_geometry() -> None:
    coords = [[-9.14, 38.72], [-8.9, 39.5], [-8.61, 41.15]]
    leg = await _router(_ok(_geojson(coords))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert (leg.distance_m, leg.duration_s) == (313400, 11801)
    assert leg.geometry[0] == A and leg.geometry[-1] == B


@pytest.mark.parametrize(
    ("profile", "ors_profile"),
    [
        ("car", "driving-car"),
        ("camper", "driving-hgv"),
        ("ev", "driving-car"),
        ("motorbike", "driving-car"),
        ("foot", "foot-walking"),
    ],
)
async def test_profiles_map_to_ors_profiles(profile: str, ors_profile: str) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_geojson([[*A], [*B]]))

    await _router(httpx.MockTransport(handler)).route(A, B, profile)  # type: ignore[arg-type]
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == f"/openrouteservice/v2/directions/{ors_profile}/geojson"
    assert json.loads(req.content)["coordinates"] == [[*A], [*B]]


async def test_key_is_sent_in_header_not_url() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_geojson([[*A], [*B]]))

    await _router(httpx.MockTransport(handler)).route(A, B, "car")
    assert seen[0].headers["Authorization"] == KEY
    assert KEY not in str(seen[0].url)


async def test_no_key_raises_not_configured_with_status_503() -> None:
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200)

    with pytest.raises(RoutingNotConfiguredError) as info:
        await OrsRouter(None, transport=httpx.MockTransport(handler)).route(A, B, "car")
    assert info.value.http_status == 503
    assert not called


async def test_429_raises_quota_error_with_status_429() -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(429, json={"error": "quota"}))
    with pytest.raises(RoutingQuotaError) as info:
        await _router(transport).route(A, B, "car")
    assert info.value.http_status == 429


@pytest.mark.parametrize("code", [2009, 2010])
async def test_no_route_found_is_unroutable_result(code: int) -> None:
    body = {"error": {"code": code, "message": "Route could not be found"}}
    transport = httpx.MockTransport(lambda r: httpx.Response(404, json=body))
    result = await _router(transport).route(A, B, "car")
    assert isinstance(result, Unroutable)


@pytest.mark.parametrize("status", [401, 403, 500, 502, 503])
async def test_other_upstream_statuses_raise_routing_error_502(status: int) -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(status, text="boom"))
    with pytest.raises(RoutingError) as info:
        await _router(transport).route(A, B, "car")
    assert info.value.http_status == 502
    assert KEY not in str(info.value)


async def test_network_error_raises_routing_error_without_key(
    caplog: pytest.LogCaptureFixture,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"cannot connect to {request.url} key={KEY}", request=request)

    caplog.set_level(logging.DEBUG)
    with pytest.raises(RoutingError) as info:
        await _router(httpx.MockTransport(handler)).route(A, B, "car")
    assert info.value.http_status == 502
    assert KEY not in str(info.value)
    assert KEY not in caplog.text


@pytest.mark.parametrize("body", [{}, {"features": []}, {"features": [{"geometry": None}]}, "x"])
async def test_malformed_response_raises_routing_error(body: object) -> None:
    with pytest.raises(RoutingError):
        await _router(_ok(body)).route(A, B, "car")


async def test_long_geometry_is_simplified_and_keeps_endpoints() -> None:
    # A nearly straight line with tiny wiggles (well under tolerance).
    coords = [[-9.0 + i * 0.001, 38.0 + i * 0.001 + (0.000001 * (i % 2))] for i in range(1000)]
    leg = await _router(_ok(_geojson(coords))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert len(leg.geometry) < 10
    assert leg.geometry[0] == (coords[0][0], coords[0][1])
    assert leg.geometry[-1] == (coords[-1][0], coords[-1][1])


def test_simplify_keeps_real_corners() -> None:
    line = [(0.0, 0.0), (0.5, 0.0), (1.0, 0.0), (1.0, 0.5), (1.0, 1.0)]
    assert simplify_line(line, tolerance_m=100) == [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0)]


def test_simplify_handles_short_and_degenerate_lines() -> None:
    assert simplify_line([(1.0, 2.0)], tolerance_m=100) == [(1.0, 2.0)]
    assert simplify_line([(1.0, 2.0), (3.0, 4.0)], tolerance_m=100) == [(1.0, 2.0), (3.0, 4.0)]
    loop = [(1.0, 2.0), (1.0, 2.5), (1.0, 2.0)]
    assert simplify_line(loop, tolerance_m=100) == loop


def test_repr_does_not_leak_key() -> None:
    assert KEY not in repr(_router(_ok({})))


def _geojson_with_countries(countryinfo: object) -> dict[str, Any]:
    body = _geojson([[*A], [*B]])
    body["features"][0]["properties"]["extras"] = {"countryinfo": countryinfo}
    return body


async def test_request_asks_for_countryinfo() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_geojson([[*A], [*B]]))

    await _router(httpx.MockTransport(handler)).route(A, B, "car")
    assert json.loads(seen[0].content)["extra_info"] == [
        "countryinfo",
        "surface",
        "waytype",
        "waycategory",
    ]


async def test_countries_are_mapped_from_ors_ids_to_iso_codes() -> None:
    # ORS ids: 11 Austria, 193 Switzerland, 160 Portugal, 74 Germany.
    info = {"values": [[0, 1, 74], [1, 2, 11], [2, 3, 193]], "summary": []}
    leg = await _router(_ok(_geojson_with_countries(info))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert leg.countries == ("AT", "CH", "DE")


async def test_unknown_and_non_european_ids_are_dropped() -> None:
    # 9999 is not in the table; 223 Zimbabwe is not European; 75 combines two countries.
    info = {"values": [[0, 1, 9999], [1, 2, 223], [2, 3, 75], [3, 4, 160]], "summary": []}
    leg = await _router(_ok(_geojson_with_countries(info))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert leg.countries == ("PT",)


async def test_missing_countryinfo_gives_no_countries() -> None:
    leg = await _router(_ok(_geojson([[*A], [*B]]))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert leg.countries == ()


@pytest.mark.parametrize(
    "info", [{"values": "x"}, {"values": [[0, 1]]}, {"values": [[0, 1, "74"]]}]
)
async def test_malformed_countryinfo_raises_routing_error(info: object) -> None:
    with pytest.raises(RoutingError):
        await _router(_ok(_geojson_with_countries(info))).route(A, B, "car")


async def test_andorra_and_kosovo_ids_map_to_iso_codes() -> None:
    # ORS ids: 4 Andorra, 106 Kosovo.
    info = {"values": [[0, 1, 4], [1, 2, 106]], "summary": []}
    leg = await _router(_ok(_geojson_with_countries(info))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert leg.countries == ("AD", "XK")


async def test_foot_profile_requests_no_toll_or_country_extras() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        body = _geojson([[*A], [*B]])
        body["features"][0]["properties"]["extras"] = {"countryinfo": {"values": [[0, 1, 74]]}}
        return httpx.Response(200, json=body)

    leg = await _router(httpx.MockTransport(handler)).route(A, B, "foot")
    assert isinstance(leg, RoutedLeg)
    assert "extra_info" not in json.loads(seen[0].content)
    assert leg.countries == ()


# --- matrix ---

C = (2.35, 48.85)


def _matrix(durations: object) -> dict[str, Any]:
    return {"durations": durations}


async def test_matrix_returns_square_durations_and_maps_null_to_none() -> None:
    body = _matrix([[0, 100.5, None], [90, 0, 30], [None, 40, 0]])
    result = await _router(_ok(body)).matrix([A, B, C], "car")
    assert result == [[0, 100.5, None], [90, 0, 30], [None, 40, 0]]


@pytest.mark.parametrize(
    ("profile", "ors_profile"),
    [
        ("car", "driving-car"),
        ("camper", "driving-hgv"),
        ("ev", "driving-car"),
        ("motorbike", "driving-car"),
        ("foot", "foot-walking"),
    ],
)
async def test_matrix_request_uses_profile_path_header_and_duration_metric(
    profile: str, ors_profile: str
) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_matrix([[0, 1], [1, 0]]))

    await _router(httpx.MockTransport(handler)).matrix([A, B], profile)  # type: ignore[arg-type]
    req = seen[0]
    assert req.method == "POST"
    assert req.url.path == f"/openrouteservice/v2/matrix/{ors_profile}"
    assert req.headers["Authorization"] == KEY
    assert KEY not in str(req.url)
    payload = json.loads(req.content)
    assert payload["locations"] == [[*A], [*B]]
    assert payload["metrics"] == ["duration"]


async def test_matrix_without_key_raises_not_configured_and_makes_no_call() -> None:
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200)

    with pytest.raises(RoutingNotConfiguredError):
        await OrsRouter(None, transport=httpx.MockTransport(handler)).matrix([A, B], "car")
    assert not called


async def test_matrix_429_raises_quota_error_with_retry_after() -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(429, headers={"Retry-After": "17"}))
    with pytest.raises(RoutingQuotaError) as info:
        await _router(transport).matrix([A, B], "car")
    assert info.value.retry_after == 17
    assert info.value.http_status == 429


@pytest.mark.parametrize("status", [400, 401, 403, 404, 500, 503])
async def test_matrix_other_statuses_raise_routing_error_without_key(status: int) -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(status, text=f"boom {KEY}"))
    with pytest.raises(RoutingError) as info:
        await _router(transport).matrix([A, B], "car")
    assert info.value.http_status == 502
    assert KEY not in str(info.value)


async def test_matrix_network_error_does_not_leak_key(caplog: pytest.LogCaptureFixture) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"cannot connect to {request.url} key={KEY}", request=request)

    caplog.set_level(logging.DEBUG)
    with pytest.raises(RoutingError) as info:
        await _router(httpx.MockTransport(handler)).matrix([A, B], "car")
    assert KEY not in str(info.value)
    assert KEY not in caplog.text


@pytest.mark.parametrize(
    "body",
    [
        {},
        "x",
        _matrix(None),
        _matrix([[0, 1]]),  # wrong size
        _matrix([[0, 1], [1]]),  # ragged
        _matrix([[0, 1, 2], [1, 0, 2], [1, 1, 0]]),  # too big
        _matrix([[0, "a"], [1, 0]]),
        _matrix([[0, -5], [1, 0]]),
        _matrix([[0, True], [1, 0]]),
    ],
)
async def test_matrix_malformed_response_raises_routing_error(body: object) -> None:
    with pytest.raises(RoutingError):
        await _router(_ok(body)).matrix([A, B], "car")


async def test_matrix_rejects_more_than_cap_without_http_call() -> None:
    from rumbo.integrations.routing import MAX_MATRIX_POINTS

    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200)

    points = [(float(i) / 10, 40.0) for i in range(MAX_MATRIX_POINTS + 1)]
    with pytest.raises(RoutingError) as info:
        await _router(httpx.MockTransport(handler)).matrix(points, "car")
    assert not called
    assert info.value.http_status == 502


async def _urls(base_url: str | None) -> list[str]:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        if "/matrix/" in request.url.path:
            return httpx.Response(200, json=_matrix([[0, 1], [1, 0]]))
        return httpx.Response(200, json=_geojson([[8.0, 48.0], [9.0, 49.0]]))

    kwargs = {} if base_url is None else {"base_url": base_url}
    router = OrsRouter(KEY, transport=httpx.MockTransport(handler), **kwargs)  # type: ignore[arg-type]
    await router.route(A, B, "car")
    await router.matrix([A, B], "car")
    return seen


async def test_requests_go_to_the_heigit_endpoint_by_default() -> None:
    assert await _urls(None) == [
        "https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson",
        "https://api.heigit.org/openrouteservice/v2/matrix/driving-car",
    ]


async def test_requests_go_to_a_custom_base_url_and_tolerate_a_trailing_slash() -> None:
    assert await _urls("http://ors.local:8082/ors/") == [
        "http://ors.local:8082/ors/v2/directions/driving-car/geojson",
        "http://ors.local:8082/ors/v2/matrix/driving-car",
    ]


async def test_410_gone_from_the_provider_raises_routing_error_for_route_and_matrix() -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(410, text="gone"))
    with pytest.raises(RoutingError) as info:
        await _router(transport).route(A, B, "car")
    assert info.value.http_status == 502
    with pytest.raises(RoutingError):
        await _router(transport).matrix([A, B], "car")


def test_get_router_uses_ors_url_from_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    from rumbo.config import Settings
    from rumbo.integrations.routing import get_router

    monkeypatch.setenv("ORS_KEY", "k")
    monkeypatch.setenv("ORS_URL", "http://x/ors/")
    settings = Settings(_env_file=None)  # type: ignore[call-arg]
    assert get_router(settings)._base_url == "http://x/ors"


async def _capture_body(profile: str, **kwargs: Any) -> dict[str, Any]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_geojson([[*A], [*B]]))

    await _router(httpx.MockTransport(handler)).route(A, B, profile, **kwargs)  # type: ignore[arg-type]
    body: dict[str, Any] = json.loads(seen[0].content)
    return body


async def test_camper_with_dimensions_sends_only_the_set_restrictions() -> None:
    body = await _capture_body("camper", dimensions=VehicleDimensions(height_m=3.1, weight_t=3.5))
    assert body["options"] == {"profile_params": {"restrictions": {"height": 3.1, "weight": 3.5}}}


async def test_camper_sends_all_four_restrictions_in_ors_units() -> None:
    dims = VehicleDimensions(height_m=3.2, width_m=2.3, length_m=7.0, weight_t=4.5)
    body = await _capture_body("camper", dimensions=dims)
    assert body["options"]["profile_params"]["restrictions"] == {
        "height": 3.2,
        "width": 2.3,
        "length": 7.0,
        "weight": 4.5,
    }


@pytest.mark.parametrize("dims", [None, VehicleDimensions()])
async def test_camper_without_dimensions_sends_no_options(dims: VehicleDimensions | None) -> None:
    assert "options" not in await _capture_body("camper", dimensions=dims)


@pytest.mark.parametrize("profile", ["car", "ev", "motorbike", "foot"])
async def test_other_profiles_ignore_dimensions(profile: str) -> None:
    body = await _capture_body(profile, dimensions=VehicleDimensions(height_m=3.0))
    assert "options" not in body


async def test_foot_requests_no_extra_info() -> None:
    assert "extra_info" not in await _capture_body("foot")


def _with_extras(extras: object) -> dict[str, Any]:
    body = _geojson([[*A], [*B]])
    body["features"][0]["properties"]["extras"] = extras
    return body


def _surface(*pairs: tuple[int, float]) -> dict[str, Any]:
    return {"summary": [{"value": v, "distance": d, "amount": 1.0} for v, d in pairs]}


async def test_unpaved_metres_sum_the_unpaved_surface_ids() -> None:
    extras = {"surface": _surface((1, 5000.0), (3, 100.0), (10, 1200.4), (11, 300.3), (15, 0.4))}
    leg = await _router(_ok(_with_extras(extras))).route(A, B, "camper")
    assert isinstance(leg, RoutedLeg)
    assert leg.unpaved_m == 1501  # 1200.4 + 300.3 + 0.4 = 1501.1


async def test_all_paved_surface_gives_zero_unpaved() -> None:
    leg = await _router(_ok(_with_extras({"surface": _surface((1, 900.0), (3, 50.0))}))).route(
        A, B, "car"
    )
    assert isinstance(leg, RoutedLeg)
    assert leg.unpaved_m == 0


@pytest.mark.parametrize(
    "extras",
    [
        {"waytype": {"values": [[0, 1, 9]]}},
        {
            "waytype": {
                "summary": [{"value": 1, "distance": 5, "amount": 1}, {"value": 9, "distance": 2}]
            }
        },
        {"waycategory": {"values": [[0, 1, 4]]}},
        {"waycategory": {"values": [[0, 1, 12]]}},
        {"waytype": {"values": [[0, 1, 1]]}, "waycategory": {"values": [[0, 1, 4]]}},
    ],
)
async def test_ferry_is_detected_from_waytype_or_waycategory(extras: dict[str, Any]) -> None:
    leg = await _router(_ok(_with_extras(extras))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert leg.has_ferry is True


async def test_known_extras_without_ferry_give_false() -> None:
    extras = {
        "waytype": {"values": [[0, 1, 1]]},
        "waycategory": {"values": [[0, 1, 1]]},
    }
    leg = await _router(_ok(_with_extras(extras))).route(A, B, "car")
    assert isinstance(leg, RoutedLeg)
    assert leg.has_ferry is False


async def test_missing_extras_give_unknown_not_zero_or_false() -> None:
    leg = await _router(_ok(_with_extras({"countryinfo": {"values": [[0, 1, 74]]}}))).route(
        A, B, "car"
    )
    assert isinstance(leg, RoutedLeg)
    assert (leg.unpaved_m, leg.has_ferry, leg.countries) == (None, None, ("DE",))


async def test_foot_leg_has_unknown_unpaved_and_ferry() -> None:
    extras = {"surface": _surface((10, 100.0)), "waytype": {"values": [[0, 1, 9]]}}
    leg = await _router(_ok(_with_extras(extras))).route(A, B, "foot")
    assert isinstance(leg, RoutedLeg)
    assert (leg.unpaved_m, leg.has_ferry) == (None, None)


@pytest.mark.parametrize(
    "extras",
    [
        {"surface": "x"},
        {"surface": {}},
        {"surface": {"summary": "x"}},
        {"surface": {"summary": [{"value": 10}]}},
        {"surface": {"summary": [{"value": "10", "distance": 5}]}},
        {"surface": {"summary": [{"value": 10, "distance": "far"}]}},
        {"surface": {"summary": [{"value": 10, "distance": -1}]}},
        {"waytype": {"values": [[0, 1]]}},
        {"waytype": {"values": "x"}},
        {"waycategory": {"values": [[0, 1, "4"]]}},
    ],
)
async def test_malformed_surface_or_ferry_extras_raise_routing_error(extras: object) -> None:
    with pytest.raises(RoutingError):
        await _router(_ok(_with_extras(extras))).route(A, B, "car")
