"""CalDAV calendar adapter (RFC 4791) over httpx: no CalDAV library.

Works with iCloud, Nextcloud and other servers that speak plain CalDAV with Basic auth (an app
password). `calendar_id` is the absolute URL of the calendar collection and `remote_id` the
absolute URL of the event resource (its href). Both stay on the host the user configured (or a
sibling host of the same site, as iCloud's `pNN-caldav` hosts).

Security: every request goes through the SSRF-safe transport (`integrations/url_safety.py`:
https only, private ranges blocked, all DNS answers checked, connection pinned to the validated
IP). Redirects are followed by hand, at most 5 hops, and only to https on the same site, so the
Authorization header never leaves it. The URL must not carry user info. Passwords, the
Authorization header, URLs and response bodies never reach logs or exception texts.

`sync_token` is an opaque string: the calendar's ctag plus the etag of every Rumbo event
(`list_changes` diffs a fresh listing against it).
"""

from __future__ import annotations

import base64
import binascii
import dataclasses
import ipaddress
import json
import logging
import re
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from urllib.parse import quote, unquote, urljoin, urlsplit, urlunsplit
from xml.etree.ElementTree import Element, ParseError
from xml.sax.saxutils import escape
from zoneinfo import ZoneInfo

import httpx
from defusedxml import DefusedXmlException
from defusedxml import ElementTree as SafeET
from pydantic import SecretStr

from rumbo.integrations.calendar.base import (
    AuthRevoked,
    CalendarError,
    CalendarEvent,
    CalendarInfo,
    CalendarUnavailable,
    ChangeSet,
    Forbidden,
    FullResyncRequired,
    NotFound,
    PreconditionFailed,
    RateLimited,
)
from rumbo.integrations.calendar.ical import (
    date_value,
    dt_prop,
    escape_text,
    fold_line,
    stamp,
    unescape_text,
    unfold,
    vtimezone,
    zone,
)
from rumbo.integrations.url_safety import (
    Resolver,
    UnsafeUrlError,
    create_safe_client,
    validate_base_url,
)

log = logging.getLogger(__name__)
# httpx logs every request URL at INFO and httpcore at DEBUG; calendar URLs carry the account's
# principal id, so both stay at WARNING (same as the other adapters).
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

TIMEOUT = 20.0
MAX_REDIRECTS = 5
MAX_BODY = 20 * 1024 * 1024
PRODID = "-//Rumbo//Calendar sync//EN"
TOKEN_VERSION = 1
MULTIGET_BATCH = 50
_RUMBO_NAME = re.compile(r"^rumbo-.+\.ics$")

DAV = "DAV:"
CALDAV = "urn:ietf:params:xml:ns:caldav"
CS = "http://calendarserver.org/ns/"
_REDIRECTS = {301, 302, 303, 307, 308}
_XML = {"Content-Type": "application/xml; charset=utf-8"}


class UnsafeCalendarUrl(CalendarError):
    """The CalDAV server address is not usable (not https, user info, private or reserved)."""


def _check_shape(url: str) -> None:
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
        parts.port  # noqa: B018  (raises ValueError on a bad port)
    except ValueError:
        raise UnsafeCalendarUrl("invalid calendar server address") from None
    if parts.scheme != "https" or not host:
        raise UnsafeCalendarUrl("the calendar server address must use https")
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise UnsafeCalendarUrl("the calendar server address must not contain credentials")


async def validate_caldav_url(url: str, *, resolver: Resolver | None = None) -> str:
    """Check a user-typed CalDAV URL before it is stored: https, no user info, a public address
    (every DNS answer). Returns it without surrounding whitespace."""
    _check_shape(url)
    try:
        await validate_base_url(url, resolver=resolver)
    except UnsafeUrlError:
        raise UnsafeCalendarUrl("the calendar server address is not allowed") from None
    return url.strip()


# Providers whose calendar hosts legitimately differ (caldav.icloud.com serves a principal on
# pNN-caldav.icloud.com). Matched on a dot boundary; every other host must match exactly.
_SIBLING_SUFFIXES = ("icloud.com",)


def _site(host: str) -> str:
    """The key two hosts must share to be the same server: the host itself, except for the
    allowlisted provider domains and never for IP literals."""
    host = host.lower().rstrip(".")
    try:
        ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        for suffix in _SIBLING_SUFFIXES:
            if host == suffix or host.endswith("." + suffix):
                return suffix
    return host


# -- iCalendar ---------------------------------------------------------------------------


def _stem(rumbo_id: str) -> str:
    return "rumbo-" + re.sub(r"[^A-Za-z0-9_-]", "-", rumbo_id)


def resource_name(rumbo_id: str) -> str:
    """The deterministic file name of the event resource inside its calendar."""
    return f"{_stem(rumbo_id)}.ics"


def event_uid(rumbo_id: str) -> str:
    return f"{_stem(rumbo_id)}@rumbo"


def _time_lines(
    name: str, value: datetime | date, tz: str | None, years: dict[str, list[int]]
) -> str:
    if not isinstance(value, datetime):
        return f"{name};VALUE=DATE:{date_value(value)}"
    info = zone(tz) if tz and tz != "UTC" else None
    if info is None:
        return f"{name}:{stamp(value)}"
    years.setdefault(info.key, []).extend([value.year, value.astimezone(info).year])
    return dt_prop(name, value, info)


def event_to_ics(event: CalendarEvent, now: datetime) -> str:
    """The VCALENDAR text of one event (CRLF line endings), carrying UID and X-RUMBO-ID."""
    if event.rumbo_id is None:
        raise ValueError("a synced event needs a rumbo_id")
    years: dict[str, list[int]] = {}
    body = [
        "BEGIN:VEVENT",
        f"UID:{event_uid(event.rumbo_id)}",
        f"DTSTAMP:{stamp(now)}",
        _time_lines("DTSTART", event.start, event.tz, years),
        _time_lines("DTEND", event.end, event.end_tz or event.tz, years),
        f"SUMMARY:{escape_text(event.title)}",
    ]
    if event.description:
        body.append(f"DESCRIPTION:{escape_text(event.description)}")
    if event.location:
        body.append(f"LOCATION:{escape_text(event.location)}")
    body.append(f"X-RUMBO-ID:{escape_text(event.rumbo_id)}")
    body.append("END:VEVENT")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", f"PRODID:{PRODID}", "CALSCALE:GREGORIAN"]
    for key in sorted(years):
        lines.extend(vtimezone(ZoneInfo(key), min(years[key]), max(years[key])))
    lines.extend(body)
    lines.append("END:VCALENDAR")
    return "".join(fold_line(line) + "\r\n" for line in lines)


def _split_property(line: str) -> tuple[str, dict[str, str], str] | None:
    """`NAME;PARAM=v:value` -> (NAME, params, value); the first colon outside quotes splits."""
    in_quotes = False
    for i, ch in enumerate(line):
        if ch == '"':
            in_quotes = not in_quotes
        elif ch == ":" and not in_quotes:
            head, value = line[:i], line[i + 1 :]
            break
    else:
        return None
    name, *raw_params = head.split(";")
    params: dict[str, str] = {}
    for raw in raw_params:
        key, _, val = raw.partition("=")
        params[key.upper()] = val.strip('"')
    return name.upper(), params, value


def _parse_time(value: str, params: dict[str, str]) -> tuple[datetime | date, str | None]:
    if params.get("VALUE") == "DATE" or len(value) == 8:
        return datetime.strptime(value, "%Y%m%d").date(), None
    if value.endswith("Z"):
        return datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC), "UTC"
    naive = datetime.strptime(value, "%Y%m%dT%H%M%S")
    info = zone(params.get("TZID"))
    if info is None:  # floating or an unknown (e.g. Windows) zone name: read as UTC
        return naive.replace(tzinfo=UTC), "UTC"
    return naive.replace(tzinfo=info), info.key


_DURATION = re.compile(r"^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$")


def _duration(value: str) -> timedelta | None:
    m = _DURATION.match(value.strip())
    if not m:
        return None
    w, d, h, mi, s = (int(g or 0) for g in m.groups())
    return timedelta(weeks=w, days=d, hours=h, minutes=mi, seconds=s)


def parse_ics(text: str) -> CalendarEvent | None:
    """The first plain VEVENT of an iCalendar text, or None when there is none, it is
    cancelled, a recurrence override, or cannot be represented."""
    props: dict[str, tuple[dict[str, str], str]] = {}
    depth = 0
    in_event = False
    for line in unfold(text):
        parsed = _split_property(line)
        if parsed is None:
            continue
        name, params, value = parsed
        if name == "BEGIN":
            if value.upper() == "VEVENT" and not in_event:
                in_event, depth = True, 0
            elif in_event:
                depth += 1
            continue
        if name == "END":
            if in_event and depth == 0 and value.upper() == "VEVENT":
                break
            if in_event:
                depth -= 1
            continue
        if in_event and depth == 0 and name not in props:
            props[name] = (params, value)
    if not in_event or "DTSTART" not in props or "RECURRENCE-ID" in props:
        return None
    try:
        if props.get("STATUS", ({}, ""))[1].upper() == "CANCELLED":
            return None
        start, tz = _parse_time(props["DTSTART"][1], props["DTSTART"][0])
        end_tz: str | None = None
        if "DTEND" in props:
            end, zone_name = _parse_time(props["DTEND"][1], props["DTEND"][0])
            end_tz = zone_name if zone_name != tz else None
        elif "DURATION" in props and (delta := _duration(props["DURATION"][1])) is not None:
            end = start + delta
        else:
            end = start + timedelta(days=1) if not isinstance(start, datetime) else start
        if isinstance(start, datetime) != isinstance(end, datetime):
            return None
        if not isinstance(end, datetime) and end <= start:
            end = start + timedelta(days=1)
        rumbo_id = unescape_text(props.get("X-RUMBO-ID", ({}, ""))[1]).strip() or None

        def text_of(key: str) -> str | None:
            return unescape_text(props[key][1]) or None if key in props else None

        return CalendarEvent(
            title=text_of("SUMMARY") or "",
            start=start,
            end=end,
            rumbo_id=rumbo_id,
            description=text_of("DESCRIPTION"),
            location=text_of("LOCATION"),
            tz=tz,
            end_tz=end_tz,
        )
    except ValueError, OverflowError:  # hostile dates and durations
        return None


# -- XML ---------------------------------------------------------------------------------


def _q(ns: str, name: str) -> str:
    return f"{{{ns}}}{name}"


@dataclasses.dataclass
class _Response:
    href: str
    props: dict[str, Element]
    status: str = ""  # the response-level status line, when the server sent one


def _multistatus(response: httpx.Response) -> list[_Response]:
    try:
        root = SafeET.fromstring(response.content, forbid_dtd=True)
    except ParseError, DefusedXmlException, ValueError:
        raise CalendarError("calendar server sent an unreadable answer") from None
    out: list[_Response] = []
    for node in root.iter(_q(DAV, "response")):
        href = node.findtext(_q(DAV, "href"))
        if not href:
            continue
        props: dict[str, Element] = {}
        for stat in node.findall(_q(DAV, "propstat")):
            status = stat.findtext(_q(DAV, "status")) or "HTTP/1.1 200"
            if " 200" not in status:
                continue
            prop = stat.find(_q(DAV, "prop"))
            if prop is not None:
                for child in prop:
                    props[child.tag] = child
        out.append(_Response(href.strip(), props, (node.findtext(_q(DAV, "status")) or "")))
    return out


def _href_of(props: dict[str, Element], tag: str) -> str | None:
    node = props.get(tag)
    if node is None:
        return None
    href = node.findtext(_q(DAV, "href"))
    return href.strip() if href and href.strip() else None


def _propfind_body(*props: tuple[str, str]) -> bytes:
    inner = "".join(f"<x{i}:{n} xmlns:x{i}={_attr(ns)}/>" for i, (ns, n) in enumerate(props))
    head = '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:">'
    return f"{head}<D:prop>{inner}</D:prop></D:propfind>".encode()


def _attr(value: str) -> str:
    return '"' + value + '"'


_QUERY_BODY = (
    b'<?xml version="1.0" encoding="utf-8"?>'
    b'<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'
    b"<D:prop><D:getetag/><C:calendar-data/></D:prop>"
    b'<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/>'
    b"</C:comp-filter></C:filter></C:calendar-query>"
)


_ETAG_QUERY_BODY = (
    b'<?xml version="1.0" encoding="utf-8"?>'
    b'<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'
    b"<D:prop><D:getetag/></D:prop>"
    b'<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/>'
    b"</C:comp-filter></C:filter></C:calendar-query>"
)


def _multiget_body(collection: str, urls: list[str]) -> bytes:
    """`collection` is the path the server answered the listing at (after any redirect)."""
    names = (quote(unquote(urlsplit(u).path.rstrip("/").rpartition("/")[2])) for u in urls)
    hrefs = "".join(f"<D:href>{escape(collection.rstrip('/') + '/' + n)}</D:href>" for n in names)
    return (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">'
        f"<D:prop><D:getetag/><C:calendar-data/></D:prop>{hrefs}</C:calendar-multiget>"
    ).encode()


def _encode_token(ctag: str | None, etags: dict[str, str]) -> str:
    raw = json.dumps({"v": TOKEN_VERSION, "c": ctag, "e": etags}, separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode()).decode("ascii")


def _decode_token(token: str) -> tuple[str | None, dict[str, str]]:
    try:
        data = json.loads(base64.urlsafe_b64decode(token.encode("ascii")))
        if data["v"] != TOKEN_VERSION or not isinstance(data["e"], dict):
            raise ValueError
        ctag = data["c"] if isinstance(data["c"], str) else None
        return ctag, {str(k): str(v) for k, v in data["e"].items()}
    except ValueError, KeyError, TypeError, binascii.Error:
        raise FullResyncRequired("calendar sync token is invalid") from None


def _final(response: httpx.Response) -> str:
    """The URL a (possibly redirected) request ended at."""
    return str(response.extensions["final_url"])


def _retry_after(response: httpx.Response) -> float | None:
    try:
        return max(0.0, float(response.headers["Retry-After"]))
    except KeyError, ValueError:
        return None


# Errors without a more specific type are server quirks the callers work around; auth,
# unavailable, not found and rate limit are not.
_UNTYPED = (CalendarError, Forbidden)


class CalDavProvider:
    """CalendarProvider over CalDAV with Basic auth. `transport` replaces the network (tests)."""

    def __init__(
        self,
        url: str,
        username: str,
        password: SecretStr,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        resolver: Resolver | None = None,
        allow_private: bool | None = None,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        _check_shape(url)
        self._base = url.strip()
        host = urlsplit(self._base).hostname or ""
        self._site = _site(host)
        token = base64.b64encode(f"{username}:{password.get_secret_value()}".encode()).decode()
        self._auth = f"Basic {token}"
        self._clock = clock
        self._client = create_safe_client(
            inner=transport,
            resolver=resolver,
            allow_private=allow_private,
            timeout=TIMEOUT,
            follow_redirects=False,
        )
        self._home: str | None = None

    async def aclose(self) -> None:
        await self._client.aclose()

    # -- transport -----------------------------------------------------------------------

    def _resolve(self, base: str, href: str, *, same_host: bool = False) -> str:
        """Absolute https URL of `href` on this provider's site (the very host of `base` with
        `same_host`, used for redirects), else CalendarError."""
        url = urljoin(base, href)
        parts = urlsplit(url)
        if parts.scheme == "https" and parts.netloc.endswith(":443"):  # iCloud writes it
            url = urlunsplit(parts._replace(netloc=parts.netloc.removesuffix(":443")))
        try:
            _check_shape(url)
        except UnsafeCalendarUrl:
            raise UnsafeCalendarUrl("calendar server sent an address that is not allowed") from None
        host = (urlsplit(url).hostname or "").lower()
        if same_host and host != (urlsplit(base).hostname or "").lower():
            raise UnsafeCalendarUrl("calendar server redirected to another host")
        if _site(host) != self._site:
            raise UnsafeCalendarUrl("calendar server sent an address on another site")
        return url

    async def _request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        content: bytes | None = None,
        ok: tuple[int, ...] = (200, 201, 204, 207),
    ) -> httpx.Response:
        current = self._resolve(self._base, url)
        for _ in range(MAX_REDIRECTS + 1):
            try:
                request = self._client.build_request(
                    method,
                    current,
                    headers={"Authorization": self._auth, **(headers or {})},
                    content=content,
                )
                response = await self._read_capped(await self._client.send(request, stream=True))
            except UnsafeUrlError:
                raise UnsafeCalendarUrl("the calendar server address is not allowed") from None
            except httpx.HTTPError:
                raise CalendarUnavailable("calendar server unreachable") from None
            log.debug("caldav %s -> %s", method, response.status_code)
            if response.status_code in _REDIRECTS and (target := response.headers.get("Location")):
                current = self._resolve(current, target, same_host=True)
                continue
            break
        else:
            raise CalendarError("calendar server redirected too often")
        self._raise_for_status(response, ok)
        response.extensions["final_url"] = current
        return response

    @staticmethod
    async def _read_capped(response: httpx.Response) -> httpx.Response:
        """Read a streamed answer, aborting at MAX_BODY (also when it is compressed)."""
        try:
            declared = response.headers.get("Content-Length", "")
            if declared.isdigit() and int(declared) > MAX_BODY:
                raise CalendarError("calendar server answer is too large")
            body = bytearray()
            async for chunk in response.aiter_bytes():
                body.extend(chunk)
                if len(body) > MAX_BODY:
                    raise CalendarError("calendar server answer is too large")
        finally:
            await response.aclose()
        return httpx.Response(
            response.status_code,
            headers=response.headers,
            content=bytes(body),
            request=response.request,
        )

    @staticmethod
    def _raise_for_status(response: httpx.Response, ok: tuple[int, ...]) -> None:
        status = response.status_code
        if status in ok:
            return
        if status == 401:
            raise AuthRevoked("calendar credentials were rejected")
        if status == 403:
            raise Forbidden("calendar request was refused")
        if status in (404, 410):
            raise NotFound("calendar or event not found")
        if status == 412:
            raise PreconditionFailed("calendar event changed remotely")
        if status == 429:
            raise RateLimited(_retry_after(response))
        if status >= 500 and status != 501:  # 501: the method is not implemented, not down
            raise CalendarUnavailable("calendar server unavailable")
        raise CalendarError(f"calendar request failed ({status})")

    async def _propfind(
        self, url: str, props: list[tuple[str, str]], *, depth: int
    ) -> tuple[str, list[_Response]]:
        response = await self._request(
            "PROPFIND",
            url,
            headers={**_XML, "Depth": str(depth)},
            content=_propfind_body(*props),
        )
        return _final(response), _multistatus(response)

    # -- discovery -----------------------------------------------------------------------

    async def _calendar_home(self) -> str:
        if self._home:
            return self._home
        parts = urlsplit(self._base)
        candidates = []
        if parts.path in ("", "/"):
            candidates.append(f"{parts.scheme}://{parts.netloc}/.well-known/caldav")
        candidates.append(self._base)
        want = [(DAV, "current-user-principal"), (CALDAV, "calendar-home-set")]
        for candidate in candidates:
            try:
                base, responses = await self._propfind(candidate, want, depth=0)
            except NotFound:
                continue
            except CalendarError as exc:
                if candidate == candidates[-1] or isinstance(exc, AuthRevoked | UnsafeCalendarUrl):
                    raise
                continue
            for item in responses:
                home = _href_of(item.props, _q(CALDAV, "calendar-home-set"))
                if home:
                    self._home = self._resolve(base, home)
                    return self._home
            for item in responses:
                principal = _href_of(item.props, _q(DAV, "current-user-principal"))
                if principal:
                    p_base, p_responses = await self._propfind(
                        self._resolve(base, principal), want[1:], depth=0
                    )
                    for p_item in p_responses:
                        home = _href_of(p_item.props, _q(CALDAV, "calendar-home-set"))
                        if home:
                            self._home = self._resolve(p_base, home)
                            return self._home
        raise NotFound("calendar server has no calendar home")

    async def list_calendars(self) -> list[CalendarInfo]:
        home = await self._calendar_home()
        base, responses = await self._propfind(
            home,
            [
                (DAV, "resourcetype"),
                (DAV, "displayname"),
                (CALDAV, "supported-calendar-component-set"),
                (DAV, "current-user-privilege-set"),
            ],
            depth=1,
        )
        found: list[tuple[str, str, bool]] = []
        for item in responses:
            rtype = item.props.get(_q(DAV, "resourcetype"))
            if rtype is None or rtype.find(_q(CALDAV, "calendar")) is None:
                continue
            comps = item.props.get(_q(CALDAV, "supported-calendar-component-set"))
            if comps is not None and not any(
                c.get("name", "").upper() == "VEVENT" for c in comps.findall(_q(CALDAV, "comp"))
            ):
                continue
            url = self._resolve(base, item.href)
            if url.rstrip("/") == home.rstrip("/"):
                continue
            name = item.props.get(_q(DAV, "displayname"))
            label = (name.text or "").strip() if name is not None else ""
            privileges = item.props.get(_q(DAV, "current-user-privilege-set"))
            writable = True
            if privileges is not None:
                names = {child.tag for p in privileges for child in p}
                writable = bool(
                    names & {_q(DAV, "all"), _q(DAV, "write"), _q(DAV, "write-content")}
                )
            found.append((url, label or url.rstrip("/").rsplit("/", 1)[-1], writable))
        found.sort(key=lambda c: not c[2])  # writable first, server order kept otherwise
        return [
            CalendarInfo(id=url, name=name, primary=i == 0 and writable, writable=writable)
            for i, (url, name, writable) in enumerate(found)
        ]

    # -- events --------------------------------------------------------------------------

    def _event_url(self, calendar_id: str, rumbo_id: str) -> str:
        return self._resolve(
            self._base, calendar_id.rstrip("/") + "/" + quote(resource_name(rumbo_id))
        )

    def _body(self, event: CalendarEvent) -> bytes:
        return event_to_ics(event, self._clock()).encode()

    async def _etag_of(self, url: str) -> str | None:
        _, responses = await self._propfind(url, [(DAV, "getetag")], depth=0)
        for item in responses:
            node = item.props.get(_q(DAV, "getetag"))
            if node is not None and node.text:
                return node.text.strip()
        return None

    async def _put(
        self, url: str, event: CalendarEvent, conditions: dict[str, str]
    ) -> CalendarEvent:
        response = await self._request(
            "PUT",
            url,
            headers={"Content-Type": "text/calendar; charset=utf-8", **conditions},
            content=self._body(event),
            ok=(200, 201, 204),
        )
        etag = response.headers.get("ETag") or await self._etag_of(url)
        return dataclasses.replace(event, remote_id=url, etag=etag)

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        if event.rumbo_id is None:
            raise ValueError("a synced event needs a rumbo_id")
        url = self._event_url(calendar_id, event.rumbo_id)
        return await self._put(url, event, {"If-None-Match": "*"})

    async def update_event(
        self, calendar_id: str, remote_id: str, event: CalendarEvent, etag: str | None
    ) -> CalendarEvent:
        """PUT with If-Match. A stale etag raises PreconditionFailed. A resource deleted
        remotely raises NotFound or PreconditionFailed depending on the server (If-Match on a
        missing resource is 412 per RFC 7232, sabre answers 404): the caller must handle both
        by re-fetching (`get_event`/`find_by_rumbo_id`) before it overwrites or re-creates."""
        conditions = {"If-Match": etag} if etag else {}
        return await self._put(self._resolve(self._base, remote_id), event, conditions)

    async def delete_event(self, calendar_id: str, remote_id: str, etag: str | None = None) -> None:
        try:
            await self._request(
                "DELETE",
                remote_id,
                headers={"If-Match": etag} if etag else None,
                ok=(200, 202, 204),
            )
        except NotFound:
            return

    async def _fetch(self, url: str) -> CalendarEvent | None:
        response = await self._request("GET", url, ok=(200,))
        event = parse_ics(response.text)
        if event is None:
            return None
        return dataclasses.replace(
            event, remote_id=self._resolve(self._base, url), etag=response.headers.get("ETag")
        )

    async def get_event(self, calendar_id: str, remote_id: str) -> CalendarEvent:
        event = await self._fetch(remote_id)
        if event is None:
            raise NotFound("calendar event not found")
        return event

    async def find_by_rumbo_id(self, calendar_id: str, rumbo_id: str) -> CalendarEvent | None:
        try:
            event = await self._fetch(self._event_url(calendar_id, rumbo_id))
        except NotFound:
            return None
        return event if event is not None and event.rumbo_id == rumbo_id else None

    # -- changes -------------------------------------------------------------------------

    async def _ctag(self, calendar_id: str) -> str | None:
        _, responses = await self._propfind(calendar_id, [(CS, "getctag")], depth=0)
        for item in responses:
            node = item.props.get(_q(CS, "getctag"))
            if node is not None and node.text:
                return node.text.strip()
        return None

    async def _query(
        self, calendar_id: str, body: bytes, depth: str = "1"
    ) -> tuple[str, list[_Response]]:
        """REPORT on the collection: the URL it ended at (after redirects) and the answers."""
        response = await self._request(
            "REPORT", calendar_id, headers={**_XML, "Depth": depth}, content=body
        )
        return _final(response), _multistatus(response)

    def _collection(self, base: str) -> str:
        """The path of the collection a request ended at (after redirects), decoded."""
        return unquote(urlsplit(base).path).rstrip("/")

    def _in_collection(self, base: str, href: str, calendar_id: str) -> str | None:
        """The canonical URL of a server href when it is a direct child of the collection
        `base` (the final URL of the request) on the provider's site, else None. The comparison
        ignores percent-encoding; the result uses the form `create_event` writes, so ids stay
        stable when a server encodes hrefs differently. Hrefs from the server are untrusted."""
        try:
            url = self._resolve(base, href)
        except UnsafeCalendarUrl:
            return None
        raw = urlsplit(url).path.rstrip("/")
        parent, _, name = raw.rpartition("/")
        if not name or unquote(parent) != self._collection(base):
            return None
        return self._canon(calendar_id, unquote(name))

    def _canon(self, calendar_id: str, name: str) -> str:
        return self._resolve(self._base, calendar_id.rstrip("/") + "/" + quote(name))

    def _canon_url(self, calendar_id: str, url: str) -> str:
        """A stored href (an older token) in canonical form; anything odd stays as it is."""
        name = unquote(urlsplit(url).path.rstrip("/").rpartition("/")[2])
        try:
            return self._canon(calendar_id, name) if name else url
        except CalendarError:
            return url

    async def _etag_listing(self, calendar_id: str) -> tuple[str, dict[str, str] | None]:
        """href -> etag of every resource of the collection, without any event body. Servers
        that reject the getetag-only calendar-query are asked with a Depth 1 PROPFIND. None
        when the answer held resources but none of them in this collection (not trustworthy). Also
        returns the collection URL the answer came from, which the matching and the body fetch
        use (no state is kept between calls)."""
        try:
            base, items = await self._query(calendar_id, _ETAG_QUERY_BODY)
        except CalendarError as exc:
            if type(exc) not in _UNTYPED:  # auth, unavailable, not found, rate limit
                raise
            base, items = await self._propfind(calendar_id, [(DAV, "getetag")], depth=1)
        listing: dict[str, str] = {}
        others = 0
        for item in items:
            if unquote(urlsplit(self._resolve_quiet(base, item.href)).path).rstrip(
                "/"
            ) == self._collection(base):
                continue  # the collection itself
            url = self._in_collection(base, item.href, calendar_id)
            if url is None:
                others += 1
                continue
            node = item.props.get(_q(DAV, "getetag"))
            listing[url] = node.text.strip() if node is not None and node.text else ""
        return base, (None if others and not listing else listing)

    def _resolve_quiet(self, base: str, href: str) -> str:
        try:
            return self._resolve(base, href)
        except UnsafeCalendarUrl:
            return base + "/\0unsafe"

    async def _multiget(
        self, calendar_id: str, collection: str, hrefs: list[str]
    ) -> tuple[dict[str, CalendarEvent], set[str]]:
        """The Rumbo events behind `hrefs` (calendar-multiget on `collection`, the URL the
        listing ended at, in batches; a server that rejects it is read with one GET per href)
        and the hrefs whose body is readable but no longer a Rumbo event. The fetch never
        reports a deletion: an href the listing showed a moment ago that answers 404, 410,
        403, 500 or not at all is unsure, and the next listing decides."""
        events: dict[str, CalendarEvent] = {}
        gone: set[str] = set()
        for start in range(0, len(hrefs), MULTIGET_BATCH):
            batch = hrefs[start : start + MULTIGET_BATCH]
            try:
                _, items = await self._query_multiget(calendar_id, collection, batch)
            except CalendarError as exc:
                if type(exc) not in _UNTYPED:
                    raise
                for url in batch:
                    try:
                        event = await self._fetch(url)
                    except NotFound:
                        continue
                    except CalendarError as inner:
                        if type(inner) not in _UNTYPED:
                            raise
                        continue
                    if event is not None and event.rumbo_id is not None:
                        events[url] = event
                    else:
                        gone.add(url)
                continue
            wanted = set(batch)
            for item in items:
                found = self._in_collection(collection, item.href, calendar_id)
                if found is None or found not in wanted:
                    continue
                data = item.props.get(_q(CALDAV, "calendar-data"))
                if data is None or not data.text:
                    continue
                event = parse_ics(data.text)
                if event is None or event.rumbo_id is None:
                    gone.add(found)
                    continue
                etag_node = item.props.get(_q(DAV, "getetag"))
                etag = etag_node.text.strip() if etag_node is not None and etag_node.text else None
                events[found] = dataclasses.replace(event, remote_id=found, etag=etag)
        return events, gone

    async def _query_multiget(
        self, calendar_id: str, collection: str, batch: list[str]
    ) -> tuple[str, list[_Response]]:
        return await self._query(calendar_id, _multiget_body(urlsplit(collection).path, batch))

    async def _full_listing(self, calendar_id: str) -> dict[str, CalendarEvent]:
        """Every Rumbo event with its body in one calendar-query. Finds events by X-RUMBO-ID
        whatever their resource is named, so it serves first listings and the fallbacks."""
        events: dict[str, CalendarEvent] = {}
        base, items = await self._query(calendar_id, _QUERY_BODY)
        for item in items:
            data = item.props.get(_q(CALDAV, "calendar-data"))
            etag_node = item.props.get(_q(DAV, "getetag"))
            if data is None or not data.text:
                continue
            event = parse_ics(data.text)
            if event is None or event.rumbo_id is None:
                continue
            href = self._in_collection(base, item.href, calendar_id)
            if href is None:
                continue
            etag = etag_node.text.strip() if etag_node is not None and etag_node.text else None
            events[href] = dataclasses.replace(event, remote_id=href, etag=etag)
        return events

    async def _full_changes(
        self, calendar_id: str, ctag: str | None, previous: dict[str, str] | None
    ) -> ChangeSet:
        everything = await self._full_listing(calendar_id)
        token = _encode_token(ctag, {h: ev.etag or "" for h, ev in everything.items()})
        if previous is None:
            return ChangeSet(list(everything.values()), [], token, full=True)
        changed = [ev for h, ev in everything.items() if previous.get(h) != (ev.etag or "")]
        return ChangeSet(changed, [h for h in previous if h not in everything], token)

    async def list_changes(self, calendar_id: str, sync_token: str | None) -> ChangeSet:
        """Asks the server only for hrefs and etags, then fetches the bodies of changed
        rumbo-*.ics resources with calendar-multiget, so foreign events are never downloaded."""
        previous: dict[str, str] | None = None
        if sync_token is not None:
            old_ctag, previous = _decode_token(sync_token)
        ctag = await self._ctag(calendar_id)
        if previous is not None and ctag is not None and ctag == old_ctag:
            return ChangeSet([], [], sync_token)
        if previous is None:
            # a first listing finds Rumbo events by X-RUMBO-ID, whatever the server named them
            return await self._full_changes(calendar_id, ctag, None)
        previous = {self._canon_url(calendar_id, h): e for h, e in previous.items()}
        try:
            base, listing = await self._etag_listing(calendar_id)
        except CalendarError as exc:
            if type(exc) not in _UNTYPED:
                raise
            base, listing = "", None
        if listing is None or (not listing and previous):
            # no trustworthy listing: never report deletions from it
            return await self._full_changes(calendar_id, ctag, previous)
        # Rumbo's own resources are rumbo-*.ics; anything else is tracked only when an earlier
        # listing already identified it as a Rumbo event (a server that renamed the resource).
        tracked = {
            href: etag
            for href, etag in listing.items()
            if _RUMBO_NAME.match(unquote(href.rsplit("/", 1)[-1])) or href in previous
        }
        to_fetch = [
            href for href, etag in tracked.items() if previous.get(href) != etag or not etag
        ]
        events, gone = await self._multiget(calendar_id, base, to_fetch)
        current: dict[str, str] = {}
        unsure = False
        for href, etag in tracked.items():
            if href in gone:
                continue
            if href in events:
                current[href] = events[href].etag or etag
            elif href in to_fetch:  # no answer: keep the old entry so the next pull retries it
                unsure = True
                if href in previous:
                    current[href] = previous[href]
            else:
                current[href] = etag
        # an unsure token carries no ctag: the next pull must list again
        token = _encode_token(None if unsure else ctag, current)
        deleted = [href for href in previous if href not in current]
        return ChangeSet(list(events.values()), deleted, token)
