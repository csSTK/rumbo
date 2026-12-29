# ruff: noqa: S105, S106
import json
import logging
from datetime import UTC, date, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from zoneinfo import ZoneInfo

import httpx
import pytest

from rumbo.integrations.calendar.base import (
    AuthRevoked,
    CalendarEvent,
    CalendarUnavailable,
    Forbidden,
    FullResyncRequired,
    NotFound,
    PreconditionFailed,
    RateLimited,
)
from rumbo.integrations.calendar.google import (
    GoogleCalendarProvider,
    GoogleTokens,
    code_challenge,
    new_code_verifier,
)
from tests.integrations.calendar.helpers import (
    ACCESS,
    CLIENT_ID,
    CLIENT_SECRET,
    NOW,
    REDIRECT,
    REFRESH,
    make_oauth,
    make_tokens,
)

LISBON = ZoneInfo("Europe/Lisbon")
BERLIN = ZoneInfo("Europe/Berlin")


class Recorder:
    """A MockTransport handler: answers from a queue and keeps the requests."""

    def __init__(self, *responses: httpx.Response) -> None:
        self.responses = list(responses)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self.responses.pop(0) if self.responses else httpx.Response(200, json={})

    def body(self, index: int = -1) -> dict:  # type: ignore[type-arg]
        return json.loads(self.requests[index].content)


def provider(
    *responses: httpx.Response, tokens: GoogleTokens | None = None, on_tokens=None
) -> tuple[GoogleCalendarProvider, Recorder]:  # type: ignore[no-untyped-def]
    rec = Recorder(*responses)
    transport = httpx.MockTransport(rec)
    p = GoogleCalendarProvider(
        make_oauth(transport),
        tokens or make_tokens(),
        on_tokens=on_tokens,
        transport=transport,
        clock=lambda: NOW,
    )
    return p, rec


def token_response(access: str = "new-access", **extra: object) -> httpx.Response:
    return httpx.Response(200, json={"access_token": access, "expires_in": 3600, **extra})


def event_json(**over: object) -> dict:  # type: ignore[type-arg]
    return {
        "id": "g1",
        "etag": '"e1"',
        "summary": "Day 1",
        "start": {"date": "2026-07-02"},
        "end": {"date": "2026-07-03"},
        "extendedProperties": {"private": {"rumbo_id": "day:1"}},
        **over,
    }


# -- OAuth -----------------------------------------------------------------------------


def test_authorization_url_has_state_pkce_redirect_and_offline_consent() -> None:
    verifier = new_code_verifier()
    url = make_oauth().authorization_url("state-1", verifier)
    parts = urlsplit(url)
    q = {k: v[0] for k, v in parse_qs(parts.query).items()}
    assert f"{parts.scheme}://{parts.netloc}{parts.path}" == (
        "https://accounts.google.com/o/oauth2/v2/auth"
    )
    assert q["state"] == "state-1"
    assert q["redirect_uri"] == REDIRECT
    assert q["client_id"] == CLIENT_ID
    assert q["code_challenge"] == code_challenge(verifier)
    assert q["code_challenge_method"] == "S256"
    assert q["access_type"] == "offline"
    assert q["prompt"] == "consent"
    assert q["response_type"] == "code"
    assert set(q["scope"].split()) == {
        "https://www.googleapis.com/auth/calendar.events",
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    }
    assert CLIENT_SECRET not in url


def test_code_challenge_matches_the_rfc7636_example() -> None:
    assert (
        code_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
        == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    )


async def test_code_exchange_sends_the_verifier_and_returns_tokens() -> None:
    rec = Recorder(token_response("acc", refresh_token="ref", scope="a b"))
    oauth = make_oauth(httpx.MockTransport(rec))
    tokens = await oauth.exchange_code("the-code", "the-verifier")
    form = {k: v[0] for k, v in parse_qs(rec.requests[0].content.decode()).items()}
    assert str(rec.requests[0].url) == "https://oauth2.googleapis.com/token"
    assert form["code_verifier"] == "the-verifier"
    assert form["code"] == "the-code"
    assert form["grant_type"] == "authorization_code"
    assert form["redirect_uri"] == REDIRECT
    assert form["client_id"] == CLIENT_ID
    assert tokens.access_token == "acc"
    assert tokens.refresh_token == "ref"
    assert tokens.expires_at == NOW + timedelta(seconds=3600)


async def test_code_exchange_without_refresh_token_fails() -> None:
    oauth = make_oauth(httpx.MockTransport(Recorder(token_response("acc"))))
    with pytest.raises(Exception, match="no refresh token"):
        await oauth.exchange_code("c", "v")


async def test_refresh_keeps_the_refresh_token_unless_rotated() -> None:
    oauth = make_oauth(httpx.MockTransport(Recorder(token_response("n1"))))
    tokens = await oauth.refresh(make_tokens())
    assert (tokens.access_token, tokens.refresh_token) == ("n1", REFRESH)


async def test_refresh_invalid_grant_raises_auth_revoked() -> None:
    rec = Recorder(httpx.Response(400, json={"error": "invalid_grant"}))
    with pytest.raises(AuthRevoked):
        await make_oauth(httpx.MockTransport(rec)).refresh(make_tokens())


def test_tokens_repr_hides_secrets() -> None:
    assert ACCESS not in repr(make_tokens())
    assert REFRESH not in repr(make_tokens())


# -- token refresh in calls ---------------------------------------------------------------


async def test_expired_access_token_is_refreshed_before_the_call_and_reported() -> None:
    saved: list[GoogleTokens] = []

    async def on_tokens(t: GoogleTokens) -> None:
        saved.append(t)

    p, rec = provider(
        token_response("fresh"),
        httpx.Response(200, json={"items": []}),
        tokens=make_tokens(expires_in=30),  # inside the 60 s margin
        on_tokens=on_tokens,
    )
    await p.list_calendars()
    assert rec.requests[0].url.host == "oauth2.googleapis.com"
    assert rec.requests[1].headers["Authorization"] == "Bearer fresh"
    assert [t.access_token for t in saved] == ["fresh"]


async def test_valid_token_is_not_refreshed() -> None:
    p, rec = provider(httpx.Response(200, json={"items": []}))
    await p.list_calendars()
    assert len(rec.requests) == 1
    assert rec.requests[0].headers["Authorization"] == f"Bearer {ACCESS}"


async def test_one_401_triggers_one_refresh_and_a_retry() -> None:
    p, rec = provider(
        httpx.Response(401, json={}),
        token_response("fresh"),
        httpx.Response(200, json={"items": []}),
    )
    assert await p.list_calendars() == []
    assert [r.url.host for r in rec.requests] == [
        "www.googleapis.com",
        "oauth2.googleapis.com",
        "www.googleapis.com",
    ]
    assert rec.requests[2].headers["Authorization"] == "Bearer fresh"


async def test_second_401_raises_auth_revoked() -> None:
    p, rec = provider(
        httpx.Response(401, json={}), token_response("fresh"), httpx.Response(401, json={})
    )
    with pytest.raises(AuthRevoked):
        await p.list_calendars()
    assert len(rec.requests) == 3


async def test_revoked_refresh_token_raises_auth_revoked() -> None:
    p, _ = provider(
        httpx.Response(401, json={}), httpx.Response(400, json={"error": "invalid_grant"})
    )
    with pytest.raises(AuthRevoked):
        await p.list_calendars()


# -- calendars and events ------------------------------------------------------------------


async def test_list_calendars_puts_primary_first() -> None:
    p, rec = provider(
        httpx.Response(
            200,
            json={
                "items": [
                    {"id": "b@x", "summary": "B", "accessRole": "reader"},
                    {"id": "a@x", "summary": "A", "primary": True, "accessRole": "owner"},
                ]
            },
        )
    )
    calendars = await p.list_calendars()
    assert [(c.id, c.primary, c.writable) for c in calendars] == [
        ("a@x", True, True),
        ("b@x", False, False),
    ]


async def test_create_sends_rumbo_id_and_all_day_dates() -> None:
    p, rec = provider(httpx.Response(200, json=event_json()))
    created = await p.create_event(
        "primary",
        CalendarEvent("Day 1", date(2026, 7, 2), date(2026, 7, 3), rumbo_id="day:1"),
    )
    req = rec.requests[0]
    assert (req.method, req.url.path) == ("POST", "/calendar/v3/calendars/primary/events")
    body = rec.body()
    assert body["extendedProperties"] == {"private": {"rumbo_id": "day:1"}}
    assert body["start"]["date"] == "2026-07-02"
    assert body["end"]["date"] == "2026-07-03"
    assert body["start"].get("dateTime") is None
    assert (created.remote_id, created.etag, created.rumbo_id) == ("g1", '"e1"', "day:1")
    assert created.all_day


async def test_create_timed_event_sends_time_zone_per_end() -> None:
    p, rec = provider(httpx.Response(200, json=event_json()))
    await p.create_event(
        "primary",
        CalendarEvent(
            "Flight",
            datetime(2026, 7, 2, 9, 30, tzinfo=LISBON),
            datetime(2026, 7, 2, 13, 0, tzinfo=BERLIN),
            rumbo_id="booking:9",
            tz="Europe/Lisbon",
            end_tz="Europe/Berlin",
            description="d",
            location="LIS",
        ),
    )
    body = rec.body()
    assert body["start"] == {
        "dateTime": "2026-07-02T09:30:00+01:00",
        "timeZone": "Europe/Lisbon",
        "date": None,
    }
    assert body["end"]["timeZone"] == "Europe/Berlin"
    assert body["end"]["dateTime"] == "2026-07-02T13:00:00+02:00"
    assert (body["summary"], body["description"], body["location"]) == ("Flight", "d", "LIS")


async def test_timed_event_zone_falls_back_to_the_tzinfo_key() -> None:
    p, rec = provider(httpx.Response(200, json=event_json()))
    await p.create_event(
        "primary",
        CalendarEvent(
            "Stop",
            datetime(2026, 7, 2, 9, tzinfo=LISBON),
            datetime(2026, 7, 2, 10, tzinfo=LISBON),
        ),
    )
    assert rec.body()["start"]["timeZone"] == "Europe/Lisbon"
    assert "extendedProperties" not in rec.body()


def test_event_validation() -> None:
    with pytest.raises(ValueError):
        CalendarEvent("x", datetime(2026, 7, 2, 9), datetime(2026, 7, 2, 10))  # naive
    with pytest.raises(ValueError):
        CalendarEvent("x", date(2026, 7, 2), datetime(2026, 7, 2, 10, tzinfo=UTC))  # mixed
    with pytest.raises(ValueError):
        CalendarEvent("x", date(2026, 7, 2), date(2026, 7, 2))  # empty all-day


async def test_update_sends_if_match_and_412_raises_precondition_failed() -> None:
    p, rec = provider(httpx.Response(412, json={}))
    ev = CalendarEvent("T", date(2026, 7, 2), date(2026, 7, 3), rumbo_id="day:1")
    with pytest.raises(PreconditionFailed):
        await p.update_event("primary", "g1", ev, '"e1"')
    assert rec.requests[0].headers["If-Match"] == '"e1"'
    assert rec.requests[0].method == "PATCH"
    assert rec.requests[0].url.path.endswith("/events/g1")


async def test_update_switches_all_day_to_timed_by_nulling_the_date() -> None:
    p, rec = provider(httpx.Response(200, json=event_json()))
    await p.update_event(
        "primary",
        "g1",
        CalendarEvent(
            "T", datetime(2026, 7, 2, 9, tzinfo=LISBON), datetime(2026, 7, 2, 10, tzinfo=LISBON)
        ),
        None,
    )
    assert rec.body()["start"]["date"] is None
    assert "If-Match" not in rec.requests[0].headers


async def test_delete_sends_if_match_and_ignores_a_missing_event() -> None:
    p, rec = provider(httpx.Response(204), httpx.Response(404, json={}), httpx.Response(410))
    await p.delete_event("primary", "g1", '"e1"')
    assert rec.requests[0].headers["If-Match"] == '"e1"'
    await p.delete_event("primary", "g1")
    await p.delete_event("primary", "g1")


async def test_get_event_not_found_and_cancelled() -> None:
    p, _ = provider(httpx.Response(404, json={}), httpx.Response(200, json={"status": "cancelled"}))
    with pytest.raises(NotFound):
        await p.get_event("primary", "g1")
    with pytest.raises(NotFound):
        await p.get_event("primary", "g1")


async def test_find_by_rumbo_id_queries_the_private_property() -> None:
    p, rec = provider(
        httpx.Response(200, json={"items": [event_json(status="cancelled"), event_json(id="g2")]})
    )
    found = await p.find_by_rumbo_id("primary", "day:1")
    assert found is not None and found.remote_id == "g2"
    assert rec.requests[0].url.params["privateExtendedProperty"] == "rumbo_id=day:1"


async def test_calendar_id_is_url_quoted() -> None:
    p, rec = provider(httpx.Response(200, json={"items": []}))
    await p.find_by_rumbo_id("me@example.com", "day:1")
    assert "/calendars/me%40example.com/events" in str(rec.requests[0].url)


# -- list_changes ----------------------------------------------------------------------


async def test_full_listing_returns_only_rumbo_events_and_the_token() -> None:
    foreign = event_json(id="f", extendedProperties=None)
    p, rec = provider(
        httpx.Response(200, json={"items": [event_json(), foreign], "nextSyncToken": "tok-1"})
    )
    changes = await p.list_changes("primary", None)
    assert [e.remote_id for e in changes.changed] == ["g1"]
    assert changes.next_token == "tok-1"
    assert changes.full and changes.deleted == []
    assert "syncToken" not in rec.requests[0].url.params


async def test_incremental_listing_passes_sync_token_and_reports_deletions() -> None:
    timed = event_json(
        id="g3",
        start={"dateTime": "2026-07-02T10:30:00+01:00", "timeZone": "Europe/Lisbon"},
        end={"dateTime": "2026-07-02T11:30:00+01:00", "timeZone": "Europe/Lisbon"},
        extendedProperties={"private": {"rumbo_id": "stop:3"}},
    )
    p, rec = provider(
        httpx.Response(
            200,
            json={
                "items": [timed, {"id": "g9", "status": "cancelled"}],
                "nextSyncToken": "tok-2",
            },
        )
    )
    changes = await p.list_changes("primary", "tok-1")
    params = rec.requests[0].url.params
    assert params["syncToken"] == "tok-1"
    assert params["showDeleted"] == "true"
    assert changes.next_token == "tok-2"
    assert changes.deleted == ["g9"]
    assert not changes.full
    (event,) = changes.changed
    assert event.rumbo_id == "stop:3"
    assert event.start == datetime(2026, 7, 2, 10, 30, tzinfo=LISBON)
    assert event.tz == "Europe/Lisbon" and event.end_tz is None
    assert event.end - event.start == timedelta(hours=1)


async def test_list_changes_follows_pages() -> None:
    p, rec = provider(
        httpx.Response(200, json={"items": [event_json()], "nextPageToken": "p2"}),
        httpx.Response(200, json={"items": [event_json(id="g2")], "nextSyncToken": "tok-9"}),
    )
    changes = await p.list_changes("primary", "tok")
    assert [e.remote_id for e in changes.changed] == ["g1", "g2"]
    assert rec.requests[1].url.params["pageToken"] == "p2"
    assert rec.requests[1].url.params["syncToken"] == "tok"


async def test_410_on_list_changes_raises_full_resync_required() -> None:
    p, _ = provider(httpx.Response(410, json={}))
    with pytest.raises(FullResyncRequired):
        await p.list_changes("primary", "stale")


# -- errors ----------------------------------------------------------------------------


async def test_429_raises_rate_limited_with_retry_after() -> None:
    p, _ = provider(httpx.Response(429, headers={"Retry-After": "17"}, json={}))
    with pytest.raises(RateLimited) as err:
        await p.list_calendars()
    assert err.value.retry_after == 17


async def test_403_rate_limit_reason_and_5xx_and_network_errors() -> None:
    body = {"error": {"errors": [{"reason": "userRateLimitExceeded"}]}}
    p, _ = provider(httpx.Response(403, json=body), httpx.Response(503, json={}))
    with pytest.raises(RateLimited) as err:
        await p.list_calendars()
    assert err.value.retry_after is None
    with pytest.raises(CalendarUnavailable):
        await p.list_calendars()

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("secret-host-detail")

    broken = GoogleCalendarProvider(
        make_oauth(), make_tokens(), transport=httpx.MockTransport(boom), clock=lambda: NOW
    )
    with pytest.raises(CalendarUnavailable) as unavailable:
        await broken.list_calendars()
    assert "secret-host-detail" not in str(unavailable.value)
    assert unavailable.value.__cause__ is None


# -- no secrets in logs or errors -------------------------------------------------------


async def test_no_secret_reaches_logs_or_exception_texts(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    secrets = [CLIENT_SECRET, ACCESS, REFRESH, "auth-code-777", "new-access", "Bearer"]
    rec = Recorder(
        token_response("new-access", refresh_token="rotated-refresh"),
        httpx.Response(401, json={"error": {"message": "Bearer new-access bad"}}),
        token_response("new-access-2"),
        httpx.Response(200, json={"items": []}),
        httpx.Response(401, json={}),
        token_response("new-access-3"),
        httpx.Response(401, json={"error": "secret-body-text"}),
    )
    transport = httpx.MockTransport(rec)
    oauth = make_oauth(transport)
    tokens = await oauth.exchange_code("auth-code-777", "verifier-1")
    p = GoogleCalendarProvider(oauth, tokens, transport=transport, clock=lambda: NOW)
    await p.list_calendars()
    errors: list[str] = []
    for call in (p.list_calendars(),):
        try:
            await call
        except AuthRevoked as exc:
            errors.append(str(exc) + repr(exc))
    assert errors
    await p.aclose()
    text = caplog.text + "".join(errors)
    for secret in [*secrets, "rotated-refresh", "secret-body-text", "new-access-3", "verifier-1"]:
        assert secret not in text


async def test_403_without_a_known_reason_on_create_and_update_raises_forbidden() -> None:
    body = {"error": {"errors": [{"reason": "forbidden"}]}}
    p, _ = provider(httpx.Response(403, json=body), httpx.Response(403, json={}))
    ev = CalendarEvent("T", date(2026, 7, 2), date(2026, 7, 3), rumbo_id="day:1")
    with pytest.raises(Forbidden):
        await p.create_event("primary", ev)
    with pytest.raises(Forbidden):
        await p.update_event("primary", "g1", ev, None)
