import logging
from datetime import UTC, date, datetime
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pytest

from rumbo.integrations.transport import (
    DbTimetablesSource,
    TrainQuery,
    TransportFailure,
    TransportNotFound,
    TransportOff,
    TransportRateLimited,
    TransportStatus,
)

from .conftest import fixture

BERLIN = ZoneInfo("Europe/Berlin")
CLIENT_ID = "client-id-123"
API_KEY = "super-secret-db-key"
NOW = datetime(2026, 11, 13, 5, 0, tzinfo=UTC)  # well before the 12:02 departure
DEP_HINT = datetime(2026, 11, 13, 12, 2, tzinfo=BERLIN)
ARR_HINT = datetime(2026, 11, 13, 17, 45, tzinfo=BERLIN)


def _query(**over: object) -> TrainQuery:
    base: dict[str, object] = {
        "train_number": "ICE 578",
        "service_date": date(2026, 11, 13),
        "origin_name": "Frankfurt(Main)Hbf",
        "destination_name": "Berlin Hbf",
    }
    base.update(over)
    return TrainQuery(**base)  # type: ignore[arg-type]


class Server:
    """Routes DB Timetables paths to fixture files and records the requests."""

    def __init__(self, fchg: str = "db_fchg_ontime.xml", /, **over: Any) -> None:
        self.requests: list[httpx.Request] = []
        self.routes: dict[str, tuple[int, bytes] | tuple[int, bytes, dict[str, str]]] = {
            "/station/Frankfurt%28Main%29Hbf": (200, fixture("db_station.xml")),
            "/station/Berlin%20Hbf": (200, fixture("db_station_berlin.xml")),
            "/plan/8000105/261113/12": (200, fixture("db_plan_origin.xml")),
            "/plan/8011160/261113/17": (200, fixture("db_plan_dest.xml")),
            "/fchg/8000105": (200, fixture(fchg)),
            "/fchg/8011160": (200, fixture("db_fchg_empty.xml")),
        }
        for path, value in over.items():
            self.routes["/" + path.replace("__", "/")] = value

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self._handle)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.raw_path.decode().split("/v1", 1)[1]
        if path.startswith("/plan/") and path not in self.routes:
            return httpx.Response(200, content=fixture("db_plan_empty.xml"))
        route = self.routes.get(path)
        if route is None:
            return httpx.Response(404)
        headers = route[2] if len(route) == 3 else {}
        return httpx.Response(route[0], content=route[1], headers=headers)


def _source(server: Server, **kw: object) -> DbTimetablesSource:
    return DbTimetablesSource(
        CLIENT_ID,
        API_KEY,
        transport=server.transport(),
        now=lambda: kw.get("now", NOW),  # type: ignore[arg-type,return-value]
    )


async def test_on_time_with_departure_hint() -> None:
    server = Server("db_fchg_ontime.xml")
    result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert isinstance(result, TransportStatus)
    assert result.provider == "db"
    assert result.status == "on_time"
    assert result.scheduled_departure == DEP_HINT
    assert result.expected_departure == DEP_HINT
    assert result.departure_platform == "7"
    assert result.platform_changed is False
    assert result.departure_platform_changed is False
    assert result.delay_minutes == 0
    # No arrival hint: the arrival side is left None, never guessed.
    assert result.scheduled_arrival is None and result.expected_arrival is None
    assert result.arrival_platform is None


async def test_sends_credentials_as_headers_only() -> None:
    server = Server()
    await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert server.requests
    for req in server.requests:
        assert req.headers["DB-Client-Id"] == CLIENT_ID
        assert req.headers["DB-Api-Key"] == API_KEY
        assert API_KEY not in str(req.url)
        assert req.url.host == "apis.deutschebahn.com"


async def test_scans_hours_without_a_hint_until_the_train_is_found() -> None:
    server = Server()
    result = await _source(server).fetch(_query())
    assert isinstance(result, TransportStatus)
    assert result.scheduled_departure == DEP_HINT
    hours = [r.url.path.rsplit("/", 1)[1] for r in server.requests if "/plan/" in r.url.path]
    assert hours == [f"{h:02d}" for h in range(13)]  # stops at 12, the first hit


async def test_delayed_train() -> None:
    result = await _source(Server("db_fchg_delayed.xml")).fetch(
        _query(scheduled_departure=DEP_HINT)
    )
    assert isinstance(result, TransportStatus)
    assert result.status == "delayed"
    assert result.delay_minutes == 15
    assert result.expected_departure == datetime(2026, 11, 13, 12, 17, tzinfo=BERLIN)
    assert result.scheduled_departure == DEP_HINT


async def test_cancelled_train() -> None:
    result = await _source(Server("db_fchg_cancelled.xml")).fetch(
        _query(scheduled_departure=DEP_HINT)
    )
    assert isinstance(result, TransportStatus)
    assert result.status == "cancelled"


async def test_platform_change() -> None:
    result = await _source(Server("db_fchg_platform.xml")).fetch(
        _query(scheduled_departure=DEP_HINT)
    )
    assert isinstance(result, TransportStatus)
    assert result.departure_platform == "9"
    assert result.platform_changed is True
    assert result.departure_platform_changed is True


async def test_diverted_train_when_the_path_changed() -> None:
    result = await _source(Server("db_fchg_diverted.xml")).fetch(
        _query(scheduled_departure=DEP_HINT)
    )
    assert isinstance(result, TransportStatus)
    assert result.status == "diverted"


async def test_no_realtime_entry_means_scheduled() -> None:
    result = await _source(Server("db_fchg_empty.xml")).fetch(_query(scheduled_departure=DEP_HINT))
    assert isinstance(result, TransportStatus)
    assert result.status == "scheduled"
    assert result.expected_departure == DEP_HINT
    assert result.delay_minutes is None


async def test_departed_once_the_expected_departure_passed() -> None:
    now = datetime(2026, 11, 13, 12, 5, tzinfo=BERLIN)
    result = await _source(Server(), now=now).fetch(_query(scheduled_departure=DEP_HINT))
    assert isinstance(result, TransportStatus)
    assert result.status == "departed"


async def test_arrival_from_destination_board_with_arrival_hint() -> None:
    server = Server("db_fchg_ontime.xml", fchg__8011160=(200, fixture("db_fchg_dest_delayed.xml")))
    result = await _source(server).fetch(
        _query(scheduled_departure=DEP_HINT, scheduled_arrival=ARR_HINT)
    )
    assert isinstance(result, TransportStatus)
    assert result.scheduled_arrival == ARR_HINT
    assert result.expected_arrival == datetime(2026, 11, 13, 18, 2, tzinfo=BERLIN)
    assert result.arrival_platform == "14"
    assert result.platform_changed is True  # the arrival platform differs from plan
    assert result.departure_platform_changed is False
    assert result.delay_minutes == 17  # the arrival delay wins when known


async def test_arrived_once_the_expected_arrival_passed() -> None:
    now = datetime(2026, 11, 13, 18, 30, tzinfo=BERLIN)
    server = Server("db_fchg_ontime.xml", fchg__8011160=(200, fixture("db_fchg_dest_delayed.xml")))
    result = await _source(server, now=now).fetch(
        _query(scheduled_departure=DEP_HINT, scheduled_arrival=ARR_HINT)
    )
    assert isinstance(result, TransportStatus)
    assert result.status == "arrived"


async def test_station_ids_skip_the_name_lookup() -> None:
    server = Server()
    result = await _source(server).fetch(
        _query(scheduled_departure=DEP_HINT, origin_id="8000105", destination_id="8011160")
    )
    assert isinstance(result, TransportStatus)
    assert not any("/station/" in r.url.path for r in server.requests)


async def test_unknown_train_is_not_found() -> None:
    result = await _source(Server()).fetch(
        _query(train_number="ICE 9999", scheduled_departure=DEP_HINT)
    )
    assert isinstance(result, TransportNotFound)
    assert result.provider == "db"


async def test_wrong_category_is_not_found() -> None:
    result = await _source(Server()).fetch(
        _query(train_number="IC 578", scheduled_departure=DEP_HINT)
    )
    assert isinstance(result, TransportNotFound)


async def test_unknown_station_is_not_found() -> None:
    server = Server(**{"station__Frankfurt%28Main%29Hbf": (200, fixture("db_station_none.xml"))})
    result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert isinstance(result, TransportNotFound)
    assert result.reason == "unknown_station"


async def test_unparseable_train_number_is_not_found() -> None:
    result = await _source(Server()).fetch(_query(train_number="Sonderzug"))
    assert isinstance(result, TransportNotFound)


async def test_rate_limited_with_retry_after() -> None:
    server = Server(**{"plan__8000105__261113__12": (429, b"", {"Retry-After": "42"})})
    result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert result == TransportRateLimited(provider="db", retry_after_s=42)


async def test_rate_limited_without_retry_after() -> None:
    server = Server(**{"fchg__8000105": (429, b"")})
    result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert result == TransportRateLimited(provider="db", retry_after_s=None)


async def test_malformed_xml_is_a_failure_not_an_exception() -> None:
    server = Server(**{"plan__8000105__261113__12": (200, fixture("db_malformed.xml"))})
    result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert isinstance(result, TransportFailure)
    assert result.reason == "malformed_response"


async def test_xml_entity_expansion_is_rejected() -> None:
    server = Server(**{"fchg__8000105": (200, fixture("db_entity_bomb.xml"))})
    result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert isinstance(result, TransportFailure)


async def test_oversized_response_is_a_failure() -> None:
    server = Server(**{"fchg__8000105": (200, b"<timetable>" + b" " * (9 * 1024 * 1024))})
    result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert isinstance(result, TransportFailure)
    assert result.reason == "response_too_large"


async def test_auth_and_server_errors_are_failures() -> None:
    for status, reason in ((401, "unauthorized"), (403, "unauthorized"), (503, "upstream_error")):
        server = Server(**{"plan__8000105__261113__12": (status, b"")})
        result = await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
        assert result == TransportFailure(provider="db", reason=reason)


async def test_timeout_is_a_failure() -> None:
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    src = DbTimetablesSource(
        CLIENT_ID, API_KEY, transport=httpx.MockTransport(boom), now=lambda: NOW
    )
    result = await src.fetch(_query(scheduled_departure=DEP_HINT))
    assert result == TransportFailure(provider="db", reason="timeout")


@pytest.mark.parametrize(
    ("client_id", "api_key"), [(None, None), (CLIENT_ID, None), (None, API_KEY), ("", API_KEY)]
)
async def test_not_configured_is_off_without_any_request(
    client_id: str | None, api_key: str | None
) -> None:
    server = Server()
    src = DbTimetablesSource(client_id, api_key, transport=server.transport())
    assert await src.fetch(_query()) == TransportOff(provider="db")
    assert server.requests == []


async def test_key_never_logged(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    for name in ("db_fchg_ontime.xml", "db_fchg_cancelled.xml"):
        await _source(Server(name)).fetch(_query(scheduled_departure=DEP_HINT))
    server = Server(**{"plan__8000105__261113__12": (200, fixture("db_malformed.xml"))})
    await _source(server).fetch(_query(scheduled_departure=DEP_HINT))
    assert API_KEY not in caplog.text
    assert CLIENT_ID not in caplog.text
    assert logging.getLogger("httpx").level >= logging.WARNING
