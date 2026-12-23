import logging
from datetime import UTC, date, datetime, timedelta

import httpx
import pytest

from rumbo.integrations.transport import (
    SwissOjpSource,
    TrainQuery,
    TransportFailure,
    TransportNotFound,
    TransportOff,
    TransportRateLimited,
    TransportStatus,
)

from .conftest import fixture

API_KEY = "super-secret-swiss-key"
NOW = datetime(2026, 11, 13, 5, 0, tzinfo=UTC)
DEP = datetime(2026, 11, 13, 9, 2, tzinfo=UTC)
ARR = datetime(2026, 11, 13, 9, 58, tzinfo=UTC)


def _query(**over: object) -> TrainQuery:
    base: dict[str, object] = {
        "train_number": "IR 1718",
        "service_date": date(2026, 11, 13),
        "origin_name": "Bern",
        "destination_name": "Zürich HB",
        "origin_id": "8507000",
        "destination_id": "8503000",
    }
    base.update(over)
    return TrainQuery(**base)  # type: ignore[arg-type]


class Server:
    def __init__(self, stop_events: str | tuple[int, bytes, dict[str, str]]) -> None:
        self.requests: list[httpx.Request] = []
        self.stop_events = stop_events
        self.location: dict[str, str] = {
            "Bern": "swiss_location.xml",
            "Zürich HB": "swiss_location_zurich.xml",
        }

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self._handle)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        body = request.content.decode()
        if "OJPLocationInformationRequest" in body:
            for name, fx in self.location.items():
                if f"<Name>{name}</Name>" in body or f">{name}<" in body:
                    return httpx.Response(200, content=fixture(fx))
            return httpx.Response(200, content=fixture("swiss_location_none.xml"))
        if isinstance(self.stop_events, tuple):
            status, content, headers = self.stop_events
            return httpx.Response(status, content=content, headers=headers)
        return httpx.Response(200, content=fixture(self.stop_events))


def _source(server: Server, now: datetime = NOW) -> SwissOjpSource:
    return SwissOjpSource(API_KEY, transport=server.transport(), now=lambda: now)


async def test_on_time() -> None:
    result = await _source(Server("swiss_ontime.xml")).fetch(_query())
    assert isinstance(result, TransportStatus)
    assert result.provider == "sbb"
    assert result.status == "on_time"
    assert result.scheduled_departure == DEP and result.expected_departure == DEP
    assert result.scheduled_arrival == ARR and result.expected_arrival == ARR
    assert result.departure_platform == "7"
    assert result.arrival_platform == "31"
    assert result.platform_changed is False
    assert result.departure_platform_changed is False
    assert result.delay_minutes == 0


async def test_request_uses_bearer_and_fixed_host() -> None:
    server = Server("swiss_ontime.xml")
    await _source(server).fetch(_query())
    req = server.requests[-1]
    assert req.headers["Authorization"] == f"Bearer {API_KEY}"
    assert req.url.host == "api.opentransportdata.swiss"
    assert req.method == "POST"
    body = req.content.decode()
    assert "OJPStopEventRequest" in body and "8507000" in body
    assert API_KEY not in body


async def test_delayed() -> None:
    result = await _source(Server("swiss_delayed.xml")).fetch(_query())
    assert isinstance(result, TransportStatus)
    assert result.status == "delayed"
    assert result.delay_minutes == 13  # the arrival delay (+13) wins over departure (+12)
    assert result.expected_departure == datetime(2026, 11, 13, 9, 14, tzinfo=UTC)
    assert result.expected_arrival == datetime(2026, 11, 13, 10, 11, tzinfo=UTC)


async def test_cancelled() -> None:
    result = await _source(Server("swiss_cancelled.xml")).fetch(_query())
    assert isinstance(result, TransportStatus)
    assert result.status == "cancelled"


async def test_platform_change() -> None:
    result = await _source(Server("swiss_platform.xml")).fetch(_query())
    assert isinstance(result, TransportStatus)
    assert result.departure_platform == "9"
    assert result.arrival_platform == "33"
    assert result.platform_changed is True
    assert result.departure_platform_changed is True


async def test_no_estimates_means_scheduled() -> None:
    result = await _source(Server("swiss_scheduled.xml")).fetch(_query())
    assert isinstance(result, TransportStatus)
    assert result.status == "scheduled"
    assert result.delay_minutes is None


async def test_departed_and_arrived_follow_the_clock() -> None:
    server = Server("swiss_ontime.xml")
    dep = await _source(server, datetime(2026, 11, 13, 9, 10, tzinfo=UTC)).fetch(_query())
    arr = await _source(server, datetime(2026, 11, 13, 10, 0, tzinfo=UTC)).fetch(_query())
    assert isinstance(dep, TransportStatus) and dep.status == "departed"
    assert isinstance(arr, TransportStatus) and arr.status == "arrived"


async def test_station_names_are_resolved_when_ids_are_missing() -> None:
    server = Server("swiss_ontime.xml")
    result = await _source(server).fetch(_query(origin_id=None, destination_id=None))
    assert isinstance(result, TransportStatus)
    assert any(b"OJPLocationInformationRequest" in r.content for r in server.requests)


async def test_unknown_origin_name_is_not_found() -> None:
    server = Server("swiss_ontime.xml")
    result = await _source(server).fetch(_query(origin_id=None, origin_name="Nirgendwo"))
    assert isinstance(result, TransportNotFound)
    assert result.reason == "unknown_station"


async def test_unknown_train_is_not_found() -> None:
    result = await _source(Server("swiss_unknown.xml")).fetch(_query())
    assert isinstance(result, TransportNotFound)
    assert result.provider == "sbb"


async def test_other_operating_day_is_not_found() -> None:
    result = await _source(Server("swiss_ontime.xml")).fetch(
        _query(service_date=date(2026, 11, 14))
    )
    assert isinstance(result, TransportNotFound)


async def test_rate_limited_with_retry_after() -> None:
    result = await _source(Server((429, b"", {"Retry-After": "30"}))).fetch(_query())
    assert result == TransportRateLimited(provider="sbb", retry_after_s=30)


async def test_malformed_xml_is_a_failure() -> None:
    result = await _source(Server("swiss_malformed.xml")).fetch(_query())
    assert isinstance(result, TransportFailure)
    assert result.reason == "malformed_response"


async def test_entity_expansion_is_rejected() -> None:
    bomb = fixture("db_entity_bomb.xml")
    result = await _source(Server((200, bomb, {}))).fetch(_query())
    assert isinstance(result, TransportFailure)


async def test_auth_failure_and_timeout() -> None:
    result = await _source(Server((401, b"", {}))).fetch(_query())
    assert result == TransportFailure(provider="sbb", reason="unauthorized")

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("slow", request=request)

    src = SwissOjpSource(API_KEY, transport=httpx.MockTransport(boom), now=lambda: NOW)
    assert await src.fetch(_query()) == TransportFailure(provider="sbb", reason="timeout")


@pytest.mark.parametrize("key", [None, ""])
async def test_not_configured_is_off_without_any_request(key: str | None) -> None:
    server = Server("swiss_ontime.xml")
    src = SwissOjpSource(key, transport=server.transport())
    assert await src.fetch(_query()) == TransportOff(provider="sbb")
    assert server.requests == []


async def test_key_never_logged(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    await _source(Server("swiss_ontime.xml")).fetch(_query())
    await _source(Server("swiss_malformed.xml")).fetch(_query())
    await _source(Server((429, b"", {}))).fetch(_query())
    assert API_KEY not in caplog.text
    assert logging.getLogger("httpx").level >= logging.WARNING


# Departs Bern 2026-11-13 00:10 Zurich time (23:10Z) on a run whose operating day is the 12th.
OVERNIGHT_DEP = datetime(2026, 11, 12, 23, 12, tzinfo=UTC)


async def test_train_started_before_midnight_matches_with_departure_hint() -> None:
    result = await _source(Server("swiss_overnight.xml")).fetch(
        _query(scheduled_departure=OVERNIGHT_DEP)
    )
    assert isinstance(result, TransportStatus)
    assert result.scheduled_departure == OVERNIGHT_DEP


async def test_same_number_a_day_later_does_not_match_with_departure_hint() -> None:
    result = await _source(Server("swiss_next_day_same_number.xml")).fetch(
        _query(scheduled_departure=OVERNIGHT_DEP)
    )
    assert isinstance(result, TransportNotFound)


async def test_previous_operating_day_needs_a_departure_hint() -> None:
    result = await _source(Server("swiss_overnight.xml")).fetch(_query())
    assert isinstance(result, TransportNotFound)


async def test_same_day_event_a_few_minutes_off_the_hint_still_matches() -> None:
    result = await _source(Server("swiss_ontime.xml")).fetch(
        _query(scheduled_departure=DEP + timedelta(minutes=10))
    )
    assert isinstance(result, TransportStatus)


async def test_previous_operating_day_outside_the_tolerance_does_not_match() -> None:
    result = await _source(Server("swiss_overnight.xml")).fetch(
        _query(scheduled_departure=OVERNIGHT_DEP + timedelta(minutes=6))
    )
    assert isinstance(result, TransportNotFound)


async def test_arrival_only_platform_change_is_not_a_departure_change() -> None:
    result = await _source(Server("swiss_arrival_platform.xml")).fetch(_query())
    assert isinstance(result, TransportStatus)
    assert result.departure_platform == "7"
    assert result.arrival_platform == "33"
    assert result.platform_changed is True
    assert result.departure_platform_changed is False
