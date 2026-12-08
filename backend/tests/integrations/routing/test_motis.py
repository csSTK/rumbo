import asyncio
from datetime import UTC, datetime, timedelta, timezone
from typing import Any

import httpx
import pytest

from rumbo.config import Settings
from rumbo.integrations.routing import (
    MotisTransitRouter,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    TransitPlan,
    Unroutable,
    get_transit_router,
)

BASE = "https://motis.example.test"
CONTACT = "ops@example.test"
A = (13.405, 52.52)  # lon, lat
B = (13.3777, 52.5163)
DEPART = datetime(2026, 12, 1, 9, 30, tzinfo=UTC)


def _leg(mode: str, **extra: Any) -> dict[str, Any]:
    return {
        "mode": mode,
        "from": {"name": "A", "lat": 52.52, "lon": 13.405},
        "to": {"name": "B", "lat": 52.51, "lon": 13.39},
        "startTime": "2026-12-01T09:35:00Z",
        "endTime": "2026-12-01T09:45:00Z",
        "duration": 600,
        **extra,
    }


SAMPLE: dict[str, Any] = {
    "from": {"name": "ignored"},
    "direct": [],
    "itineraries": [
        {
            "duration": 1500,
            "startTime": "2026-12-01T09:35:00Z",
            "endTime": "2026-12-01T10:00:00Z",
            "transfers": 1,
            "legs": [
                _leg("WALK", distance=350.4, duration=300, endTime="2026-12-01T09:40:00Z"),
                _leg(
                    "SUBWAY",
                    startTime="2026-12-01T09:41:00+00:00",
                    endTime="2026-12-01T09:50:00+00:00",
                    duration=540,
                    routeShortName="U2",
                    routeLongName="U Pankow - Ruhleben",
                    headsign="Ruhleben",
                ),
                _leg(
                    "FUNICULAR", startTime="2026-12-01T09:51:00Z", duration=420, routeShortName="F"
                ),
            ],
        },
        {
            "duration": 9,
            "startTime": "2026-12-01T09:00:00Z",
            "endTime": "2026-12-01T09:00:09Z",
            "legs": [],
        },
    ],
}


def _router(handler: Any, contact: str | None = CONTACT) -> MotisTransitRouter:
    return MotisTransitRouter(BASE, contact, transport=httpx.MockTransport(handler))


def _ok(body: object) -> Any:
    return lambda r: httpx.Response(200, json=body)


async def test_request_uses_plan_path_lat_lon_order_and_iso_time() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=SAMPLE)

    await _router(handler).plan(A, B, DEPART.astimezone(timezone(timedelta(hours=2))))
    (request,) = seen
    assert request.url.path == "/api/v1/plan"
    assert request.url.params["fromPlace"] == "52.52,13.405"
    assert request.url.params["toPlace"] == "52.5163,13.3777"
    assert request.url.params["time"] == "2026-12-01T09:30:00Z"


async def test_user_agent_has_app_name_version_and_contact() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=SAMPLE)

    await _router(handler).plan(A, B, DEPART)
    agent = seen[0].headers["User-Agent"]
    assert agent.startswith("Rumbo/0.") and agent.endswith(f"({CONTACT})")


async def test_maps_sample_to_plan_with_walk_and_transit_parts() -> None:
    plan = await _router(_ok(SAMPLE)).plan(A, B, DEPART)
    assert isinstance(plan, TransitPlan)
    assert (plan.duration_s, plan.transfers) == (1500, 1)
    assert plan.departure == datetime(2026, 12, 1, 9, 35, tzinfo=UTC)
    assert plan.arrival == datetime(2026, 12, 1, 10, 0, tzinfo=UTC)
    walk, subway, other = plan.parts
    assert (walk.mode, walk.distance_m, walk.duration_s) == ("walk", 350, 300)
    assert walk.line_short_name is None and walk.transit_mode is None
    assert (walk.from_name, walk.to_name) == ("A", "B")
    assert subway.mode == "transit"
    assert (subway.line_short_name, subway.line_name) == ("U2", "U Pankow - Ruhleben")
    assert (subway.transit_mode, subway.headsign, subway.duration_s) == ("subway", "Ruhleben", 540)
    assert subway.departure.utcoffset() == timedelta(0)
    assert (other.mode, other.transit_mode) == ("transit", "other")


async def test_no_itinerary_is_unroutable() -> None:
    assert isinstance(await _router(_ok({"itineraries": []})).plan(A, B, DEPART), Unroutable)
    empty_legs = {"itineraries": [{**SAMPLE["itineraries"][1]}]}
    assert isinstance(await _router(_ok(empty_legs)).plan(A, B, DEPART), Unroutable)


async def test_429_is_quota_error_keeping_retry_after() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, headers={"Retry-After": "42"}, text="slow down body")

    with pytest.raises(RoutingQuotaError) as info:
        await _router(handler).plan(A, B, DEPART)
    assert info.value.retry_after == 42


async def test_429_without_retry_after() -> None:
    with pytest.raises(RoutingQuotaError) as info:
        await _router(lambda r: httpx.Response(429)).plan(A, B, DEPART)
    assert info.value.retry_after is None


def _timeout(request: httpx.Request) -> httpx.Response:
    raise httpx.ReadTimeout("timed out", request=request)


@pytest.mark.parametrize(
    "handler",
    [
        lambda r: httpx.Response(500, text="secret upstream body"),
        lambda r: httpx.Response(400, text="secret upstream body"),
        _timeout,
        lambda r: httpx.Response(200, text="secret upstream body {not json"),
        lambda r: httpx.Response(200, json={"nothing": 1}),
        lambda r: httpx.Response(200, json={"itineraries": [{"legs": [_leg("WALK")]}]}),
        lambda r: httpx.Response(
            200, json={"itineraries": [{**SAMPLE["itineraries"][0], "legs": [{"mode": "BUS"}]}]}
        ),
        lambda r: httpx.Response(
            200,
            json={
                "itineraries": [{**SAMPLE["itineraries"][0], "startTime": "2026-12-01T09:35:00"}]
            },
        ),
    ],
)
async def test_upstream_failures_are_routing_errors_without_leaking(handler: Any) -> None:
    with pytest.raises(RoutingError) as info:
        await _router(handler).plan(A, B, DEPART)
    assert not isinstance(info.value, RoutingQuotaError)
    message = str(info.value)
    assert "motis.example.test" not in message and "secret" not in message


async def test_plan_without_contact_is_not_configured() -> None:
    with pytest.raises(RoutingNotConfiguredError):
        await _router(_ok(SAMPLE), contact=None).plan(A, B, DEPART)


async def test_naive_depart_at_is_refused() -> None:
    with pytest.raises(ValueError, match="timezone"):
        await _router(_ok(SAMPLE)).plan(A, B, datetime(2026, 12, 1, 9, 30))  # noqa: DTZ001


def _settings(monkeypatch: pytest.MonkeyPatch, **env: str) -> Settings:
    for key in ("TRANSIT_URL", "TRANSIT_CONTACT", "TRANSIT_TIMEOUT"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    return Settings(_env_file=None)


def test_get_transit_router_without_contact_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(RoutingNotConfiguredError):
        get_transit_router(_settings(monkeypatch))


async def test_get_transit_router_uses_custom_url_and_contact(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = _settings(
        monkeypatch, TRANSIT_URL="https://my.motis.test/", TRANSIT_CONTACT="https://rumbo.test"
    )
    router = get_transit_router(settings)
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"itineraries": []})

    router._transport = httpx.MockTransport(handler)  # noqa: SLF001
    await router.plan(A, B, DEPART)
    assert str(seen[0].url).startswith("https://my.motis.test/api/v1/plan?")
    assert seen[0].headers["User-Agent"].endswith("(https://rumbo.test)")


def test_transit_settings_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _settings(monkeypatch)
    assert settings.transit_url == "https://api.transitous.org"
    assert settings.transit_contact is None
    assert settings.transit_timeout == 10
    assert settings.transit_sources_url == "https://transitous.org/sources"
    assert _settings(monkeypatch, TRANSIT_CONTACT="  ").transit_contact is None


@pytest.mark.parametrize("value", ["file:///x", "ftp://x.test", "motis:8080", "http://"])
def test_transit_url_rejects_non_http(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    with pytest.raises(ValueError, match="TRANSIT_URL"):
        _settings(monkeypatch, TRANSIT_URL=value)


@pytest.mark.parametrize("value", ["ops@example.org", "https://example.org/contact"])
def test_transit_contact_accepts_email_or_url(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    assert _settings(monkeypatch, TRANSIT_CONTACT=value).transit_contact == value


@pytest.mark.parametrize(
    "value",
    ["junk", "not an email@x", "ftp://example.org", "a@b", "https://", "javascript:alert(1)"],
)
def test_transit_contact_rejects_junk(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    with pytest.raises(ValueError, match="TRANSIT_CONTACT"):
        _settings(monkeypatch, TRANSIT_CONTACT=value)


async def test_unicode_digit_retry_after_is_ignored() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, headers=[(b"Retry-After", "²".encode("latin-1"))])

    with pytest.raises(RoutingQuotaError) as info:
        await _router(handler).plan(A, B, DEPART)
    assert info.value.retry_after is None


@pytest.mark.parametrize("bad", ["Infinity", "NaN", "-5"])
async def test_non_finite_or_negative_numbers_are_routing_errors(bad: str) -> None:
    body = (
        '{"itineraries":[{"duration":' + bad + ',"startTime":"2026-12-01T09:35:00Z",'
        '"endTime":"2026-12-01T10:00:00Z","legs":[]}]}'
    )
    with pytest.raises(RoutingError):
        await _router(lambda r: httpx.Response(200, content=body)).plan(A, B, DEPART)


async def test_leg_distance_infinity_is_routing_error() -> None:
    leg = (
        '{"mode":"WALK","from":{},"to":{},"startTime":"2026-12-01T09:35:00Z",'
        '"endTime":"2026-12-01T09:36:00Z","duration":60,"distance":Infinity}'
    )
    body = (
        '{"itineraries":[{"duration":60,"startTime":"2026-12-01T09:35:00Z",'
        '"endTime":"2026-12-01T09:36:00Z","legs":[' + leg + "]}]}"
    )
    with pytest.raises(RoutingError):
        await _router(lambda r: httpx.Response(200, content=body)).plan(A, B, DEPART)


async def test_oversized_response_is_routing_error() -> None:
    padding = " " * (2 * 1024 * 1024 + 1)
    content = ('{"itineraries":[]}' + padding).encode()
    with pytest.raises(RoutingError):
        await _router(lambda r: httpx.Response(200, content=content)).plan(A, B, DEPART)


async def test_too_many_itineraries_or_long_names_are_routing_errors() -> None:
    many = {"itineraries": [SAMPLE["itineraries"][0]] * 51}
    with pytest.raises(RoutingError):
        await _router(_ok(many)).plan(A, B, DEPART)
    long_leg = {**SAMPLE["itineraries"][0]["legs"][0], "from": {"name": "x" * 1000}}
    long = {"itineraries": [{**SAMPLE["itineraries"][0], "legs": [long_leg]}]}
    with pytest.raises(RoutingError):
        await _router(_ok(long)).plan(A, B, DEPART)


@pytest.mark.parametrize(
    "value",
    [
        "https://x.test/?a=1",
        "https://x.test/#frag",
        "https://user:pw@x.test",
        "https://user@x.test",
    ],
)
def test_transit_url_rejects_query_fragment_and_userinfo(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    with pytest.raises(ValueError, match="TRANSIT_URL"):
        _settings(monkeypatch, TRANSIT_URL=value)


async def test_huge_digit_retry_after_is_ignored() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, headers={"Retry-After": "9" * 5000})

    with pytest.raises(RoutingQuotaError) as info:
        await _router(handler).plan(A, B, DEPART)
    assert info.value.retry_after is None


@pytest.mark.parametrize("value", ["javascript:alert(1)", "ftp://x.test", "https://", "x.test"])
def test_transit_sources_url_rejects_non_http(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    with pytest.raises(ValueError, match="TRANSIT_SOURCES_URL"):
        _settings(monkeypatch, TRANSIT_SOURCES_URL=value)


def test_transit_sources_url_accepts_https(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _settings(monkeypatch, TRANSIT_SOURCES_URL="https://example.org/sources")
    assert settings.transit_sources_url == "https://example.org/sources"


class _DripStream(httpx.AsyncByteStream):
    """Chunks each arrive well within the per-read timeout, but never finish."""

    def __init__(self) -> None:
        self.closed = False

    async def __aiter__(self) -> Any:
        while True:
            await asyncio.sleep(0.05)
            yield b" "

    async def aclose(self) -> None:
        self.closed = True


async def test_slow_drip_response_hits_the_overall_deadline() -> None:
    import time

    stream = _DripStream()
    router = MotisTransitRouter(
        BASE,
        CONTACT,
        timeout=0.5,
        transport=httpx.MockTransport(lambda r: httpx.Response(200, stream=stream)),
    )
    start = time.monotonic()
    with pytest.raises(RoutingError):
        async with asyncio.timeout(5):  # safety net: a regression fails fast instead of hanging
            await router.plan(A, B, DEPART)
    assert time.monotonic() - start < 1.0
    assert stream.closed
