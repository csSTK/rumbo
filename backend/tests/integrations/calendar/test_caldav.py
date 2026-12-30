# ruff: noqa: S105, S106, E501
import base64
import logging
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

import httpx
import pytest
from pydantic import SecretStr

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
from rumbo.integrations.calendar.caldav import (
    CalDavProvider,
    UnsafeCalendarUrl,
    event_to_ics,
    parse_ics,
    validate_caldav_url,
)
from tests.integrations.calendar.caldav_server import (
    AUTH,
    PASSWORD,
    USER,
    Calendar,
    Server,
    public_resolver,
)

NOW = datetime(2026, 7, 1, 12, 0, tzinfo=UTC)
NEXTCLOUD_URL = "https://cloud.example.test/remote.php/dav/"
ICLOUD_URL = "https://caldav.icloud.com"
PERSONAL = "/remote.php/dav/calendars/alice/personal/"
CAL_URL = f"https://cloud.example.test{PERSONAL}"
LISBON = ZoneInfo("Europe/Lisbon")
BERLIN = ZoneInfo("Europe/Berlin")


def provider(server: Server, url: str = NEXTCLOUD_URL, password: str = PASSWORD) -> CalDavProvider:
    return CalDavProvider(
        url,
        USER,
        SecretStr(password),
        transport=httpx.MockTransport(server),
        resolver=public_resolver,
        clock=lambda: NOW,
    )


def nextcloud(**kw: object) -> Server:
    return Server(
        "nextcloud",
        [Calendar(PERSONAL, "Personal"), Calendar("/remote.php/dav/calendars/alice/work/", "Work")],
        **kw,  # type: ignore[arg-type]
    )


def day_event(rumbo_id: str = "day:1", **kw: object) -> CalendarEvent:
    values: dict[str, object] = {
        "title": "Day 1, Lisbon; fun",
        "start": date(2026, 9, 1),
        "end": date(2026, 9, 2),
        "rumbo_id": rumbo_id,
        "description": "Line one\nLine two",
        "location": "Lisboa",
    }
    values.update(kw)
    return CalendarEvent(**values)  # type: ignore[arg-type]


def flight(rumbo_id: str = "booking:7") -> CalendarEvent:
    return CalendarEvent(
        title="TP 1234 · Berlin → Lisboa",
        start=datetime(2026, 9, 1, 8, 30, tzinfo=BERLIN),
        end=datetime(2026, 9, 1, 10, 45, tzinfo=LISBON),
        rumbo_id=rumbo_id,
        tz="Europe/Berlin",
        end_tz="Europe/Lisbon",
    )


# -- discovery ---------------------------------------------------------------------------


async def test_discovers_nextcloud_style_home_and_lists_calendars() -> None:
    server = nextcloud()
    calendars = await provider(server).list_calendars()
    assert [(c.name, c.id, c.primary, c.writable) for c in calendars] == [
        ("Personal", CAL_URL, True, True),
        ("Work", "https://cloud.example.test/remote.php/dav/calendars/alice/work/", False, True),
    ]
    assert all(r.headers["authorization"] == AUTH for r in server.requests)


async def test_discovers_icloud_style_through_well_known_and_sibling_host() -> None:
    home = "/123456/calendars/"
    server = Server("icloud", [Calendar(f"{home}home/", "Home"), Calendar(f"{home}work/", "Work")])
    calendars = await provider(server, ICLOUD_URL).list_calendars()
    assert [c.name for c in calendars] == ["Home", "Work"]
    assert calendars[0].id == f"https://p12-caldav.icloud.com{home}home/"
    assert server.requests[0].url.path == "/.well-known/caldav"


async def test_calendars_without_vevent_and_inboxes_are_skipped_and_read_only_listed_last() -> None:
    server = nextcloud()
    server.calendars = [
        Calendar(
            "/remote.php/dav/calendars/alice/shared/",
            "Shared",
            privileges="<D:privilege><D:read/></D:privilege>",
        ),
        Calendar("/remote.php/dav/calendars/alice/tasks/", "Tasks", comps=("VTODO",)),
        Calendar(PERSONAL, "Personal"),
    ]
    calendars = await provider(server).list_calendars()
    assert [(c.name, c.writable, c.primary) for c in calendars] == [
        ("Personal", True, True),
        ("Shared", False, False),
    ]


# -- create, update, delete --------------------------------------------------------------


async def test_create_puts_event_with_uid_rumbo_id_and_if_none_match() -> None:
    server = nextcloud()
    created = await provider(server).create_event(CAL_URL, day_event())
    put = next(r for r in server.requests if r.method == "PUT")
    assert put.headers["if-none-match"] == "*"
    assert put.headers["content-type"].startswith("text/calendar")
    body = put.content.decode()
    assert "UID:rumbo-day-1@rumbo\r\n" in body
    assert "X-RUMBO-ID:day:1\r\n" in body
    assert "DTSTART;VALUE=DATE:20260901\r\n" in body
    assert "DTEND;VALUE=DATE:20260902\r\n" in body
    assert "SUMMARY:Day 1\\, Lisbon\\; fun\r\n" in body
    assert created.remote_id == f"{CAL_URL}rumbo-day-1.ics"
    assert created.etag == '"1"'


async def test_create_timed_event_has_tzid_and_vtimezone_for_each_zone() -> None:
    server = nextcloud()
    await provider(server).create_event(CAL_URL, flight())
    body = next(r for r in server.requests if r.method == "PUT").content.decode()
    assert "DTSTART;TZID=Europe/Berlin:20260901T083000\r\n" in body
    assert "DTEND;TZID=Europe/Lisbon:20260901T104500\r\n" in body
    assert "TZID:Europe/Berlin\r\n" in body
    assert "TZID:Europe/Lisbon\r\n" in body
    assert body.count("BEGIN:VTIMEZONE") == 2


async def test_created_event_round_trips_through_get_and_find() -> None:
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, flight())
    got = await p.get_event(CAL_URL, created.remote_id or "")
    assert got == flight()
    assert (got.tz, got.end_tz) == ("Europe/Berlin", "Europe/Lisbon")
    found = await p.find_by_rumbo_id(CAL_URL, "booking:7")
    assert found is not None and found.remote_id == created.remote_id
    assert await p.find_by_rumbo_id(CAL_URL, "booking:8") is None


async def test_all_day_event_round_trips_with_exclusive_end_and_text_escapes() -> None:
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, day_event(end=date(2026, 9, 4)))
    got = await p.get_event(CAL_URL, created.remote_id or "")
    assert got == day_event(end=date(2026, 9, 4))
    assert got.description == "Line one\nLine two"


async def test_create_of_existing_uid_raises_precondition_failed() -> None:
    server = nextcloud()
    p = provider(server)
    await p.create_event(CAL_URL, day_event())
    with pytest.raises(PreconditionFailed):
        await p.create_event(CAL_URL, day_event())


async def test_update_sends_if_match_and_returns_new_etag() -> None:
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, day_event())
    updated = await p.update_event(
        CAL_URL, created.remote_id or "", day_event(title="Renamed"), created.etag
    )
    put = [r for r in server.requests if r.method == "PUT"][-1]
    assert put.headers["if-match"] == '"1"'
    assert "if-none-match" not in put.headers
    assert updated.etag == '"2"'
    assert (await p.get_event(CAL_URL, created.remote_id or "")).title == "Renamed"


async def test_update_with_stale_etag_raises_precondition_failed() -> None:
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, day_event())
    with pytest.raises(PreconditionFailed):
        await p.update_event(CAL_URL, created.remote_id or "", day_event(), '"stale"')


async def test_update_of_missing_event_raises_not_found() -> None:
    with pytest.raises(NotFound):
        await provider(nextcloud()).update_event(CAL_URL, f"{CAL_URL}gone.ics", day_event(), '"1"')


async def test_update_without_etag_is_unconditional() -> None:
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, day_event())
    await p.update_event(CAL_URL, created.remote_id or "", day_event(title="X"), None)
    assert "if-match" not in [r for r in server.requests if r.method == "PUT"][-1].headers


async def test_delete_sends_if_match_and_ignores_missing_event() -> None:
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, day_event())
    await p.delete_event(CAL_URL, created.remote_id or "", created.etag)
    assert [r for r in server.requests if r.method == "DELETE"][0].headers["if-match"] == '"1"'
    await p.delete_event(CAL_URL, created.remote_id or "")  # already gone: no error


async def test_delete_with_stale_etag_raises_precondition_failed() -> None:
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, day_event())
    with pytest.raises(PreconditionFailed):
        await p.delete_event(CAL_URL, created.remote_id or "", '"stale"')


async def test_create_without_etag_header_reads_it_with_propfind() -> None:
    server = nextcloud()

    def handler(request: httpx.Request) -> httpx.Response:
        response = server(request)
        if request.method == "PUT":
            response.headers.pop("ETag", None)
        return response

    p = CalDavProvider(
        NEXTCLOUD_URL,
        USER,
        SecretStr(PASSWORD),
        transport=httpx.MockTransport(handler),
        resolver=public_resolver,
    )
    created = await p.create_event(CAL_URL, day_event())
    assert created.etag == '"1"'


# -- changes -----------------------------------------------------------------------------


async def test_first_listing_is_full_and_reports_only_rumbo_events() -> None:
    server = nextcloud()
    p = provider(server)
    await p.create_event(CAL_URL, day_event("day:1"))
    await p.create_event(CAL_URL, day_event("day:2"))
    foreign = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART:20260901T100000Z\r\nDTEND:20260901T110000Z\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    server.calendars[0].events["dentist.ics"] = (99, foreign)
    changes = await p.list_changes(CAL_URL, None)
    assert changes.full is True
    assert sorted(e.rumbo_id or "" for e in changes.changed) == ["day:1", "day:2"]
    assert changes.deleted == []
    assert changes.next_token


async def test_unchanged_ctag_returns_no_changes_without_listing() -> None:
    server = nextcloud()
    p = provider(server)
    await p.create_event(CAL_URL, day_event())
    token = (await p.list_changes(CAL_URL, None)).next_token
    server.requests.clear()
    changes = await p.list_changes(CAL_URL, token)
    assert (changes.changed, changes.deleted, changes.full) == ([], [], False)
    assert changes.next_token == token
    assert [r.method for r in server.requests] == ["PROPFIND"]


async def test_changed_etag_is_changed_and_missing_href_is_deleted() -> None:
    server = nextcloud()
    p = provider(server)
    a = await p.create_event(CAL_URL, day_event("day:1"))
    b = await p.create_event(CAL_URL, day_event("day:2"))
    c = await p.create_event(CAL_URL, day_event("day:3"))
    token = (await p.list_changes(CAL_URL, None)).next_token
    # someone moves day 1 in their calendar app, deletes day 2 and adds day 4 remotely
    await p.update_event(CAL_URL, a.remote_id or "", day_event("day:1", title="Moved"), None)
    await p.delete_event(CAL_URL, b.remote_id or "")
    await p.create_event(CAL_URL, day_event("day:4"))
    changes = await p.list_changes(CAL_URL, token)
    assert changes.full is False
    assert sorted(e.rumbo_id or "" for e in changes.changed) == ["day:1", "day:4"]
    assert changes.deleted == [b.remote_id]
    assert c.remote_id not in changes.deleted
    # the new token reflects the new state
    again = await p.list_changes(CAL_URL, changes.next_token)
    assert (again.changed, again.deleted) == ([], [])


async def test_garbage_sync_token_requires_full_resync() -> None:
    with pytest.raises(FullResyncRequired):
        await provider(nextcloud()).list_changes(CAL_URL, "not-a-token")


async def test_listing_a_missing_calendar_raises_not_found() -> None:
    with pytest.raises(NotFound):
        await provider(nextcloud()).list_changes("https://cloud.example.test/nope/", None)


# -- errors ------------------------------------------------------------------------------


async def test_wrong_password_raises_auth_revoked() -> None:
    with pytest.raises(AuthRevoked):
        await provider(nextcloud(), password="wrong").list_calendars()


async def test_401_on_a_later_request_raises_auth_revoked() -> None:
    server = nextcloud()
    p = provider(server)
    await p.create_event(CAL_URL, day_event())
    server.status_override = lambda r: httpx.Response(401)
    with pytest.raises(AuthRevoked):
        await p.list_changes(CAL_URL, None)


async def test_429_and_5xx_and_network_errors_map_to_neutral_errors() -> None:
    server = nextcloud()
    p = provider(server)
    server.status_override = lambda r: httpx.Response(429, headers={"Retry-After": "30"})
    with pytest.raises(RateLimited) as limited:
        await p.list_changes(CAL_URL, None)
    assert limited.value.retry_after == 30
    server.status_override = lambda r: httpx.Response(503)
    with pytest.raises(CalendarUnavailable):
        await p.list_changes(CAL_URL, None)

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("secret detail")

    down = CalDavProvider(
        NEXTCLOUD_URL,
        USER,
        SecretStr(PASSWORD),
        transport=httpx.MockTransport(boom),
        resolver=public_resolver,
    )
    with pytest.raises(CalendarUnavailable):
        await down.list_calendars()


async def test_malformed_xml_and_entity_bombs_are_refused() -> None:
    bomb = b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><D:multistatus xmlns:D="DAV:">&a;</D:multistatus>'
    p = CalDavProvider(
        NEXTCLOUD_URL,
        USER,
        SecretStr(PASSWORD),
        transport=httpx.MockTransport(lambda r: httpx.Response(207, content=bomb)),
        resolver=public_resolver,
    )
    with pytest.raises(Exception) as err:  # noqa: PT011
        await p.list_calendars()
    assert type(err.value).__name__ in {"CalendarError", "NotFound"}


# -- URL safety --------------------------------------------------------------------------


def unreachable(request: httpx.Request) -> httpx.Response:
    raise AssertionError("a request reached the network")


def safe_provider(url: str, resolver=public_resolver, transport=unreachable) -> CalDavProvider:  # type: ignore[no-untyped-def]
    return CalDavProvider(
        url, USER, SecretStr(PASSWORD), transport=httpx.MockTransport(transport), resolver=resolver
    )


@pytest.mark.parametrize(
    "url",
    [
        "http://cloud.example.test/dav/",
        "https://alice:secret@cloud.example.test/dav/",
        "https://alice@cloud.example.test/dav/",
        "https://:secret@cloud.example.test/dav/",
        "ftp://cloud.example.test/",
        "https:///dav/",
    ],
)
def test_constructor_rejects_http_userinfo_and_non_https(url: str) -> None:
    with pytest.raises(UnsafeCalendarUrl) as err:
        safe_provider(url)
    assert "secret" not in str(err.value)


@pytest.mark.parametrize(
    "host",
    [
        "127.0.0.1",
        "10.0.0.5",
        "192.168.1.10",
        "169.254.169.254",
        "[::1]",
        "[fe80::1]",
        "0x7f.1",
        "2130706433",
    ],
)
async def test_private_loopback_and_link_local_literals_are_blocked_before_any_request(
    host: str,
) -> None:
    p = safe_provider(f"https://{host}/dav/")
    with pytest.raises(UnsafeCalendarUrl):
        await p.list_calendars()


async def test_a_dns_answer_with_one_private_address_is_blocked() -> None:
    async def mixed(host: str, port: int) -> list[str]:
        return ["93.184.216.34", "10.0.0.7"]

    with pytest.raises(UnsafeCalendarUrl):
        await safe_provider("https://cloud.example.test/dav/", resolver=mixed).list_calendars()


async def test_validate_caldav_url_checks_shape_and_dns() -> None:
    assert await validate_caldav_url(" https://cloud.example.test/dav/ ", resolver=public_resolver)
    for bad in (
        "http://cloud.example.test/",
        "https://u:p@cloud.example.test/",
        "https://127.0.0.1/",
    ):
        with pytest.raises(UnsafeCalendarUrl):
            await validate_caldav_url(bad, resolver=public_resolver)

    async def private(host: str, port: int) -> list[str]:
        return ["10.1.2.3"]

    with pytest.raises(UnsafeCalendarUrl):
        await validate_caldav_url("https://cloud.example.test/", resolver=private)


async def test_redirect_to_a_private_address_is_blocked_before_the_credentialed_request() -> None:
    seen: list[str] = []

    async def resolver(host: str, port: int) -> list[str]:
        return ["10.0.0.9"] if host == "internal.example.test" else ["93.184.216.34"]

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers["host"])
        return httpx.Response(302, headers={"Location": "https://internal.example.test/dav/"})

    with pytest.raises(UnsafeCalendarUrl):
        await safe_provider(NEXTCLOUD_URL, resolver, handler).list_calendars()
    assert seen == ["cloud.example.test"]  # the internal host never got a request


@pytest.mark.parametrize(
    "location",
    [
        "https://evil.example.org/dav/",
        "http://cloud.example.test/dav/",
        "https://other.example.test/dav/",
        "https://alice:pw@cloud.example.test/dav/",
    ],
)
async def test_redirect_to_another_site_or_http_is_not_followed_with_credentials(
    location: str,
) -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers["host"])
        return httpx.Response(307, headers={"Location": location})

    with pytest.raises(UnsafeCalendarUrl):
        await safe_provider(NEXTCLOUD_URL, transport=handler).list_calendars()
    assert seen == ["cloud.example.test"]


async def test_redirect_loops_stop() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"Location": "/again/"})

    with pytest.raises(Exception, match="redirected too often"):
        await safe_provider(NEXTCLOUD_URL, transport=handler).list_calendars()


async def test_server_hrefs_to_other_sites_are_refused() -> None:
    server = nextcloud()
    inner = server.__call__

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/remote.php/dav/":
            from tests.integrations.calendar.caldav_server import entry, ms

            return ms(
                entry(
                    "/remote.php/dav/",
                    "<C:calendar-home-set><D:href>https://evil.example.org/cal/</D:href></C:calendar-home-set>",
                )
            )
        return inner(request)

    with pytest.raises(UnsafeCalendarUrl):
        await safe_provider(NEXTCLOUD_URL, transport=handler).list_calendars()


# -- no secrets in logs or errors --------------------------------------------------------


async def test_logs_and_errors_never_contain_password_authorization_or_credentials(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    server = nextcloud()
    p = provider(server)
    created = await p.create_event(CAL_URL, day_event())
    await p.list_changes(CAL_URL, None)
    await p.delete_event(CAL_URL, created.remote_id or "")
    errors: list[str] = []
    for attempt in (
        provider(server, password="wrong-pw-456").list_calendars(),
        p.update_event(CAL_URL, created.remote_id or "", day_event(), '"x"'),
        safe_provider("https://127.0.0.1/dav/").list_calendars(),
    ):
        try:
            await attempt
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{exc!s} {exc!r}")
    assert len(errors) == 3
    basic = base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()
    haystack = caplog.text + " ".join(errors)
    for secret in (PASSWORD, "wrong-pw-456", AUTH, basic, "Authorization", "authorization"):
        assert secret not in haystack
    assert "cloud.example.test" not in " ".join(errors)


def test_secret_password_is_not_in_the_provider_repr() -> None:
    p = provider(nextcloud())
    assert PASSWORD not in repr(p) and PASSWORD not in repr(vars(p).get("_clock", ""))


# -- iCalendar ---------------------------------------------------------------------------


def test_event_to_ics_folds_long_lines_and_escapes_injection() -> None:
    event = day_event(title="A" * 200 + "\r\nATTENDEE:mailto:x@y", description="x;y,z\\")
    text = event_to_ics(event, NOW)
    assert all(len(line.encode()) <= 75 for line in text.split("\r\n"))
    assert "\r\nATTENDEE" not in text
    parsed = parse_ics(text)
    assert parsed is not None and parsed.title.startswith("AAAA")
    assert parsed.description == "x;y,z\\"


def test_parse_ics_reads_duration_utc_cancelled_and_overrides() -> None:
    base = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART:20260901T100000Z\r\n{}SUMMARY:S\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    event = parse_ics(base.format("DURATION:PT90M\r\n"))
    assert event is not None and event.end == datetime(2026, 9, 1, 11, 30, tzinfo=UTC)
    assert parse_ics(base.format("STATUS:CANCELLED\r\n")) is None
    assert parse_ics(base.format("RECURRENCE-ID:20260901T100000Z\r\n")) is None
    assert parse_ics("garbage") is None
    nested = base.format("").replace(
        "SUMMARY:S", "BEGIN:VALARM\r\nSUMMARY:alarm\r\nEND:VALARM\r\nSUMMARY:S"
    )
    parsed = parse_ics(nested)
    assert parsed is not None and parsed.title == "S"


# -- sibling hosts, hostile iCalendar, response size -------------------------------------


def _home_set_server(home_host: str, url: str) -> tuple[CalDavProvider, list[str]]:
    from tests.integrations.calendar.caldav_server import entry, ms

    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers["host"])
        return ms(
            entry(
                request.url.path,
                f"<C:calendar-home-set><D:href>https://{home_host}/cal/</D:href></C:calendar-home-set>",
            )
        )

    return safe_provider(url, transport=handler), seen


@pytest.mark.parametrize(
    ("base", "other"),
    [
        ("https://a.co.uk/dav/", "b.co.uk"),
        ("https://x.github.io/dav/", "y.github.io"),
        ("https://x.duckdns.org/dav/", "evil.duckdns.org"),
        ("https://8.8.8.8/dav/", "8.8.4.4"),
        ("https://caldav.icloud.com/", "evil-icloud.com"),
        ("https://caldav.icloud.com/", "icloud.com.evil.org"),
        ("https://cloud.example.test/dav/", "other.example.test"),
    ],
)
async def test_server_hrefs_only_reach_the_same_host_or_an_icloud_sibling(
    base: str, other: str
) -> None:
    p, seen = _home_set_server(other, base)
    with pytest.raises(UnsafeCalendarUrl):
        await p.list_calendars()
    assert len(seen) == 1  # credentials went to the configured host only


async def test_icloud_sibling_hosts_are_still_accepted() -> None:
    server = Server("icloud", [Calendar("/123456/calendars/home/", "Home")])
    calendars = await provider(server, "https://caldav.icloud.com").list_calendars()
    assert calendars[0].id == "https://p12-caldav.icloud.com/123456/calendars/home/"


def test_hostile_durations_and_dates_read_as_no_event() -> None:
    head = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\n"
    tail = "SUMMARY:S\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    assert parse_ics(f"{head}DTSTART:20260901T100000Z\r\nDURATION:P99999999999W\r\n{tail}") is None
    assert parse_ics(f"{head}DTSTART;VALUE=DATE:99991231\r\n{tail}") is None


async def test_hostile_event_does_not_break_the_listing() -> None:
    server = nextcloud()
    p = provider(server)
    await p.create_event(CAL_URL, day_event("day:1"))
    evil = (
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e\r\nX-RUMBO-ID:day:9\r\n"
        "DTSTART;VALUE=DATE:99991231\r\nSUMMARY:x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )
    server.calendars[0].events["evil.ics"] = (50, evil)
    changes = await p.list_changes(CAL_URL, None)
    assert [e.rumbo_id for e in changes.changed] == ["day:1"]


async def test_oversized_answers_are_refused_early_and_while_streaming(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from rumbo.integrations.calendar import caldav

    monkeypatch.setattr(caldav, "MAX_BODY", 1000)
    pulled = 0

    async def endless():  # type: ignore[no-untyped-def]
        nonlocal pulled
        for _ in range(10_000):
            pulled += 1
            yield b"x" * 500

    def streaming(request: httpx.Request) -> httpx.Response:
        return httpx.Response(207, content=endless())

    def declared(request: httpx.Request) -> httpx.Response:
        return httpx.Response(207, headers={"Content-Length": "5000"}, content=b"x" * 5000)

    with pytest.raises(Exception, match="too large"):
        await safe_provider(NEXTCLOUD_URL, transport=streaming).list_calendars()
    assert pulled < 10
    with pytest.raises(Exception, match="too large"):
        await safe_provider(NEXTCLOUD_URL, transport=declared).list_calendars()


# -- listing without downloading foreign events -------------------------------------------

FOREIGN_ICS = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:{n}\r\nDTSTART:20260901T100000Z\r\nDTEND:20260901T110000Z\r\nSUMMARY:Foreign {n}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"


def with_foreign(server: Server, count: int = 30) -> None:
    for i in range(count):
        server.calendars[0].events[f"other-{i}.ics"] = (1000 + i, FOREIGN_ICS.format(n=i))


async def test_a_pull_with_a_token_never_downloads_foreign_event_bodies() -> None:
    server = nextcloud()
    p = provider(server)
    await p.create_event(CAL_URL, day_event("day:1"))
    await p.create_event(CAL_URL, day_event("day:2"))
    token = (await p.list_changes(CAL_URL, None)).next_token
    with_foreign(server)
    await p.update_event(
        CAL_URL, CAL_URL + "rumbo-day-2.ics", day_event("day:2", title="Moved"), None
    )
    server.served_ics.clear()
    again = await p.list_changes(CAL_URL, token)
    assert [e.rumbo_id for e in again.changed] == ["day:2"]
    assert server.served_ics == ["rumbo-day-2.ics"]
    assert again.deleted == []


async def test_a_first_listing_finds_a_rumbo_event_the_server_renamed() -> None:
    server = nextcloud()
    p = provider(server)
    server.calendars[0].events["server-chose-this.ics"] = (5, event_to_ics(day_event("day:1"), NOW))
    first = await p.list_changes(CAL_URL, None)
    assert [e.rumbo_id for e in first.changed] == ["day:1"]
    # and it stays tracked afterwards
    server.calendars[0].ctag += 1
    again = await p.list_changes(CAL_URL, first.next_token)
    assert (again.changed, again.deleted) == ([], [])


async def test_large_calendars_are_fetched_in_multiget_batches() -> None:
    from rumbo.integrations.calendar import caldav

    server = nextcloud()
    p = provider(server)
    for i in range(caldav.MULTIGET_BATCH + 5):
        await p.create_event(CAL_URL, day_event(f"day:{i}"))
    token = (await p.list_changes(CAL_URL, None)).next_token
    for i in range(caldav.MULTIGET_BATCH + 5):
        name = f"rumbo-day-{i}.ics"
        n, ics = server.calendars[0].events[name]
        server.calendars[0].events[name] = (n + 1000, ics)
    server.calendars[0].ctag += 1
    server.requests.clear()
    changes = await p.list_changes(CAL_URL, token)
    assert len(changes.changed) == caldav.MULTIGET_BATCH + 5
    multigets = [r for r in server.requests if b"calendar-multiget" in r.content]
    assert len(multigets) == 2


async def test_unparseable_rumbo_resource_is_reported_deleted() -> None:
    server = nextcloud()
    p = provider(server)
    a = await p.create_event(CAL_URL, day_event("day:1"))
    token = (await p.list_changes(CAL_URL, None)).next_token
    cancelled = (
        server.calendars[0]
        .events["rumbo-day-1.ics"][1]
        .replace("SUMMARY:", "STATUS:CANCELLED\r\nSUMMARY:")
    )
    server.calendars[0].events["rumbo-day-1.ics"] = (77, cancelled)
    server.calendars[0].ctag += 1
    changes = await p.list_changes(CAL_URL, token)
    assert (changes.changed, changes.deleted) == ([], [a.remote_id])


async def test_renamed_rumbo_resource_stays_tracked_once_known() -> None:
    server = nextcloud()
    p = provider(server)
    # a server that stored the event under its own name; an old token already knows it
    ics = event_to_ics(day_event("day:1"), NOW)
    server.calendars[0].events["abc123.ics"] = (5, ics)
    href = CAL_URL + "abc123.ics"
    from rumbo.integrations.calendar.caldav import _encode_token

    token = _encode_token("ctag-0", {href: '"4"'})
    changes = await p.list_changes(CAL_URL, token)
    assert [e.remote_id for e in changes.changed] == [href]
    assert changes.deleted == []


@pytest.mark.parametrize("mode", ["etag", "multiget", "all"])
async def test_servers_rejecting_the_light_queries_still_sync(mode: str) -> None:
    server = nextcloud(reject_reports=mode)
    p = provider(server)
    await p.create_event(CAL_URL, day_event("day:1"))
    with_foreign(server, 3)
    first = await p.list_changes(CAL_URL, None)
    assert [e.rumbo_id for e in first.changed] == ["day:1"]
    await p.create_event(CAL_URL, day_event("day:2"))
    second = await p.list_changes(CAL_URL, first.next_token)
    assert [e.rumbo_id for e in second.changed] == ["day:2"]


async def test_hrefs_outside_the_collection_are_ignored() -> None:
    server = nextcloud()
    inner = server.__call__

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "REPORT":
            from tests.integrations.calendar.caldav_server import entry, ms

            return ms(
                entry(
                    "/remote.php/dav/calendars/alice/work/rumbo-day-9.ics",
                    '<D:getetag>"1"</D:getetag>',
                ),
                entry("https://evil.example.org/x/rumbo-day-8.ics", '<D:getetag>"1"</D:getetag>'),
            )
        return inner(request)

    changes = await safe_provider(NEXTCLOUD_URL, transport=handler).list_changes(CAL_URL, None)
    assert changes.changed == []


# -- doubt never means deleted ------------------------------------------------------------


async def two_events() -> tuple[Server, CalDavProvider, str]:
    server = nextcloud()
    p = provider(server)
    await p.create_event(CAL_URL, day_event("day:1"))
    await p.create_event(CAL_URL, day_event("day:2"))
    token = (await p.list_changes(CAL_URL, None)).next_token or ""
    return server, p, token


def touch(server: Server, *names: str) -> None:
    cal = server.calendars[0]
    for name in names:
        n, ics = cal.events[name]
        cal.events[name] = (n + 1000, ics)
    cal.ctag += 1


@pytest.mark.parametrize("code", [403, 500, 507])
async def test_a_multiget_error_for_one_href_keeps_it_and_retries_next_pull(code: int) -> None:
    server, p, token = await two_events()
    touch(server, "rumbo-day-1.ics", "rumbo-day-2.ics")
    server.href_status["rumbo-day-1.ics"] = code
    partial = await p.list_changes(CAL_URL, token)
    assert [e.rumbo_id for e in partial.changed] == ["day:2"]
    assert partial.deleted == []
    server.href_status.clear()
    retry = await p.list_changes(CAL_URL, partial.next_token)  # same ctag as before
    assert [e.rumbo_id for e in retry.changed] == ["day:1"]
    assert retry.deleted == []


@pytest.mark.parametrize("code", [404, 410])
async def test_a_multiget_404_or_410_is_unsure_and_the_next_listing_reports_the_deletion(
    code: int,
) -> None:
    server, p, token = await two_events()
    touch(server, "rumbo-day-1.ics")
    server.href_status["rumbo-day-1.ics"] = code
    first = await p.list_changes(CAL_URL, token)
    assert (first.changed, first.deleted) == ([], [])
    del server.calendars[0].events["rumbo-day-1.ics"]  # it really is gone now
    server.href_status.clear()
    server.calendars[0].ctag += 1
    second = await p.list_changes(CAL_URL, first.next_token)
    assert second.deleted == [CAL_URL + "rumbo-day-1.ics"]
    third = await p.list_changes(CAL_URL, second.next_token)
    assert third.deleted == []


@pytest.mark.parametrize("mode", ["etag", "multiget", "etag+multiget"])
async def test_a_token_pull_on_a_fresh_provider_names_the_collection_in_every_fetch(
    mode: str,
) -> None:
    server, p, token = await two_events()
    touch(server, "rumbo-day-1.ics")
    server.reject_reports = mode
    server.requests.clear()
    changes = await provider(server).list_changes(CAL_URL, token)
    assert [e.rumbo_id for e in changes.changed] == ["day:1"]
    assert changes.deleted == []
    fetches = [r for r in server.requests if r.method == "GET" or b"multiget" in r.content]
    assert fetches
    for r in fetches:
        assert PERSONAL + "rumbo-day-1.ics" in (
            r.url.path if r.method == "GET" else r.content.decode()
        )


@pytest.mark.parametrize("mode", [None, "etag", "multiget", "etag+multiget"])
async def test_one_provider_used_for_two_calendars_in_turn_keeps_them_apart(
    mode: str | None,
) -> None:
    work = "/remote.php/dav/calendars/alice/work/"
    work_url = f"https://cloud.example.test{work}"
    server, p, token = await two_events()
    await p.create_event(work_url, day_event("day:7"))
    work_token = (await p.list_changes(work_url, None)).next_token
    touch(server, "rumbo-day-1.ics")
    n, ics = server.calendars[1].events["rumbo-day-7.ics"]
    server.calendars[1].events["rumbo-day-7.ics"] = (n + 1000, ics)
    server.calendars[1].ctag += 1
    server.reject_reports = mode
    fresh = provider(server)
    first = await fresh.list_changes(work_url, work_token)
    second = await fresh.list_changes(CAL_URL, token)
    assert [e.rumbo_id for e in first.changed] == ["day:7"]
    assert [e.rumbo_id for e in second.changed] == ["day:1"]
    assert first.deleted == second.deleted == []


async def test_an_href_omitted_from_the_multiget_answer_is_not_deleted() -> None:
    server, p, token = await two_events()
    touch(server, "rumbo-day-1.ics")
    server.omit.add("rumbo-day-1.ics")
    changes = await p.list_changes(CAL_URL, token)
    assert (changes.changed, changes.deleted) == ([], [])
    server.omit.clear()
    retry = await p.list_changes(CAL_URL, changes.next_token)
    assert [e.rumbo_id for e in retry.changed] == ["day:1"]


async def test_a_new_event_whose_multiget_fails_is_not_in_the_token() -> None:
    server, p, token = await two_events()
    await p.create_event(CAL_URL, day_event("day:3"))
    server.href_status["rumbo-day-3.ics"] = 500
    changes = await p.list_changes(CAL_URL, token)
    assert (changes.changed, changes.deleted) == ([], [])
    server.href_status.clear()
    retry = await p.list_changes(CAL_URL, changes.next_token)
    assert [e.rumbo_id for e in retry.changed] == ["day:3"]


async def test_differently_encoded_hrefs_match_the_same_resources() -> None:
    server, p, token = await two_events()
    server.encode_hrefs = True
    touch(server, "rumbo-day-1.ics")
    changes = await p.list_changes(CAL_URL, token)
    assert [e.remote_id for e in changes.changed] == [CAL_URL + "rumbo-day-1.ics"]
    assert changes.deleted == []


async def test_a_calendar_that_moved_behind_a_redirect_is_still_matched() -> None:
    server, p, token = await two_events()
    inner = server.__call__
    old = "/remote.php/dav/calendars/alice/old/"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == old:
            return httpx.Response(
                301, headers={"Location": f"https://cloud.example.test{PERSONAL}"}
            )
        return inner(request)

    touch(server, "rumbo-day-1.ics")
    moved = provider_with(handler)
    changes = await moved.list_changes(f"https://cloud.example.test{old}", token)
    assert changes.deleted == []
    assert [e.rumbo_id for e in changes.changed] == ["day:1"]


def provider_with(handler):  # type: ignore[no-untyped-def]
    return CalDavProvider(
        NEXTCLOUD_URL,
        USER,
        SecretStr(PASSWORD),
        transport=httpx.MockTransport(handler),
        resolver=public_resolver,
        clock=lambda: NOW,
    )


async def test_an_answer_with_no_matching_resource_falls_back_to_the_full_query() -> None:
    server, p, token = await two_events()
    touch(server, "rumbo-day-1.ics")
    inner = server.__call__

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "REPORT" and b"calendar-data" not in request.content:
            from tests.integrations.calendar.caldav_server import entry, ms

            return ms(entry("/elsewhere/rumbo-day-1.ics", '<D:getetag>"1"</D:getetag>'))
        return inner(request)

    changes = await provider_with(handler).list_changes(CAL_URL, token)
    assert changes.deleted == []
    assert [e.rumbo_id for e in changes.changed] == ["day:1"]


async def test_an_empty_listing_with_known_events_falls_back_to_the_full_query() -> None:
    server, p, token = await two_events()
    server.calendars[0].ctag += 1
    inner = server.__call__

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "REPORT" and b"calendar-data" not in request.content:
            from tests.integrations.calendar.caldav_server import ms

            return ms()
        return inner(request)

    changes = await provider_with(handler).list_changes(CAL_URL, token)
    assert (changes.changed, changes.deleted) == ([], [])


async def test_a_token_written_by_the_previous_version_still_works() -> None:
    from rumbo.integrations.calendar.caldav import _encode_token

    server, p, _ = await two_events()
    cal = server.calendars[0]
    server.calendars[0].events["server-chose-this.ics"] = (5, event_to_ics(day_event("day:9"), NOW))
    old = _encode_token(
        "ctag-0",
        {
            CAL_URL + "rumbo-day-1.ics": cal.events["rumbo-day-1.ics"]
            and f'"{cal.events["rumbo-day-1.ics"][0]}"',
            CAL_URL + "rumbo-day-2.ics": f'"{cal.events["rumbo-day-2.ics"][0]}"',
            CAL_URL + "server-chose-this.ics": '"5"',
        },
    )
    changes = await p.list_changes(CAL_URL, old)
    assert (changes.changed, changes.deleted) == ([], [])


async def test_403_on_create_and_update_raises_forbidden() -> None:
    p = provider_with(lambda request: httpx.Response(403))
    with pytest.raises(Forbidden):
        await p.create_event(CAL_URL, day_event())
    with pytest.raises(Forbidden):
        await p.update_event(CAL_URL, f"{CAL_URL}x.ics", day_event(), None)
