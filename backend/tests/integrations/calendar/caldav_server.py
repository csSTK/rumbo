# ruff: noqa: E501
"""A tiny in-memory CalDAV server behind `httpx.MockTransport` for the adapter tests."""

from __future__ import annotations

import base64
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from urllib.parse import unquote

import httpx

PUBLIC_IP = "93.184.216.34"
USER = "alice@example.test"
PASSWORD = "app-secret-pw-123"  # noqa: S105
AUTH = "Basic " + base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()


async def public_resolver(host: str, port: int) -> list[str]:
    return [PUBLIC_IP]


def ms(*responses: str) -> httpx.Response:
    body = '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/">{}</D:multistatus>'.format(
        "".join(responses)
    )
    return httpx.Response(207, content=body.encode(), headers={"Content-Type": "text/xml"})


def entry(href: str, props: str) -> str:
    return (
        f"<D:response><D:href>{href}</D:href><D:propstat><D:prop>{props}</D:prop>"
        "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
    )


@dataclass
class Calendar:
    path: str
    name: str
    comps: tuple[str, ...] = ("VEVENT",)
    privileges: str | None = None  # raw XML inside current-user-privilege-set
    ctag: int = 1
    events: dict[str, tuple[int, str]] = field(default_factory=dict)  # name -> (etag n, ics)


@dataclass
class Server:
    """`style` picks the discovery layout: `icloud` (well-known redirect, principal and home on
    a sibling host) or `nextcloud` (the user pastes the DAV root, home on the same host)."""

    style: str = "nextcloud"
    calendars: list[Calendar] = field(default_factory=list)
    requests: list[httpx.Request] = field(default_factory=list)
    status_override: Callable[[httpx.Request], httpx.Response | None] | None = None
    reject_reports: str | None = None  # etag | multiget | all (all: only the full query works)
    href_status: dict[str, int] = field(default_factory=dict)  # name -> status in a multiget
    omit: set[str] = field(default_factory=set)  # names left out of multiget answers
    encode_hrefs: bool = False  # write '-' as %2D in answered hrefs
    served_ics: list[str] = field(default_factory=list)  # resource names whose body went out
    _etag: int = 0

    def next_etag(self) -> int:
        self._etag += 1
        return self._etag

    # layout -------------------------------------------------------------------------
    @property
    def home_path(self) -> str:
        return (
            "/123456/calendars/" if self.style == "icloud" else "/remote.php/dav/calendars/alice/"
        )

    @property
    def principal_path(self) -> str:
        return (
            "/123456/principal/"
            if self.style == "icloud"
            else "/remote.php/dav/principals/users/alice/"
        )

    @property
    def principal_href(self) -> str:
        if self.style == "icloud":
            return f"https://p12-caldav.icloud.com:443{self.principal_path}"
        return self.principal_path

    @property
    def home_href(self) -> str:
        if self.style == "icloud":
            return f"https://p12-caldav.icloud.com:443{self.home_path}"
        return self.home_path

    def calendar_at(self, path: str) -> Calendar | None:
        for cal in self.calendars:
            if path.startswith(cal.path):
                return cal
        return None

    # handler ------------------------------------------------------------------------
    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.status_override and (forced := self.status_override(request)) is not None:
            return forced
        if request.headers.get("authorization") != AUTH:
            return httpx.Response(401)
        path = request.url.path
        if request.method == "PROPFIND":
            return self.propfind(request, path)
        if request.method == "REPORT":
            cal = self.calendar_at(path)
            assert cal is not None
            body = request.content.decode()
            etag_only = "calendar-data" not in body
            multiget = "calendar-multiget" in body
            if self.reject_reports == "all" and (etag_only or multiget):
                return httpx.Response(501)
            if self.reject_reports in ("etag", "etag+multiget") and etag_only:
                return httpx.Response(400)
            if self.reject_reports in ("multiget", "etag+multiget") and multiget:
                return httpx.Response(501)
            if "calendar-multiget" in body:
                wanted = re.findall(r"<D:href>([^<]*)</D:href>", body)
                names = [unquote(h)[len(cal.path) :] for h in wanted]
                return self._report(cal, names, True)
            return self._report(cal, None, "calendar-data" in body)
        cal = self.calendar_at(path)
        if cal is None:
            return httpx.Response(404)
        name = path[len(cal.path) :]
        if request.method == "PUT":
            exists = name in cal.events
            if request.headers.get("if-none-match") == "*" and exists:
                return httpx.Response(412)
            if "if-match" in request.headers:
                if not exists:
                    return httpx.Response(404)
                if request.headers["if-match"] != f'"{cal.events[name][0]}"':
                    return httpx.Response(412)
            n = self.next_etag()
            cal.events[name] = (n, request.content.decode())
            cal.ctag += 1
            return httpx.Response(204 if exists else 201, headers={"ETag": f'"{n}"'})
        if request.method == "DELETE":
            if name not in cal.events:
                return httpx.Response(404)
            if (
                "if-match" in request.headers
                and request.headers["if-match"] != f'"{cal.events[name][0]}"'
            ):
                return httpx.Response(412)
            del cal.events[name]
            cal.ctag += 1
            return httpx.Response(204)
        if request.method == "GET":
            if name not in cal.events:
                return httpx.Response(404)
            n, ics = cal.events[name]
            return httpx.Response(200, content=ics.encode(), headers={"ETag": f'"{n}"'})
        return httpx.Response(405)

    def _report(self, cal: Calendar, names: list[str] | None, data: bool) -> httpx.Response:
        out = []
        for name, (n, ics) in cal.events.items():
            if names is not None and name not in names:
                continue
            if name in self.omit and names is not None:
                continue
            href = (
                f"{cal.path}{name}".replace("-", "%2D")
                if self.encode_hrefs
                else f"{cal.path}{name}"
            )
            if name in self.href_status and names is not None:
                code = self.href_status[name]
                out.append(
                    f"<D:response><D:href>{href}</D:href><D:status>HTTP/1.1 {code} X</D:status></D:response>"
                )
                continue
            props = f'<D:getetag>"{n}"</D:getetag>'
            if data:
                self.served_ics.append(name)
                props += f"<C:calendar-data>{_x(ics)}</C:calendar-data>"
            out.append(entry(href, props))
        return ms(*out)

    def propfind(self, request: httpx.Request, path: str) -> httpx.Response:
        body = request.content.decode()
        if (
            self.reject_reports == "all"
            and "getetag" in body
            and request.headers.get("depth") == "1"
        ):
            return httpx.Response(501)
        if path == "/.well-known/caldav":
            if self.style == "icloud":
                return httpx.Response(301, headers={"Location": "https://caldav.icloud.com/"})
            return httpx.Response(404)
        if path in ("/", "/remote.php/dav", "/remote.php/dav/"):
            if self.style == "nextcloud" and path == "/":
                return httpx.Response(404)
            return ms(
                entry(
                    path,
                    f"<D:current-user-principal><D:href>{self.principal_href}</D:href>"
                    "</D:current-user-principal>",
                )
            )
        if path == self.principal_path:
            return ms(
                entry(
                    path,
                    f"<C:calendar-home-set><D:href>{self.home_href}</D:href></C:calendar-home-set>",
                )
            )
        if path.rstrip("/") == self.home_path.rstrip("/"):
            items = []
            for cal in self.calendars:
                comps = "".join(f'<C:comp name="{c}"/>' for c in cal.comps)
                privs = (
                    f"<D:current-user-privilege-set>{cal.privileges}</D:current-user-privilege-set>"
                    if cal.privileges is not None
                    else ""
                )
                items.append(
                    entry(
                        cal.path,
                        "<D:resourcetype><D:collection/><C:calendar/></D:resourcetype>"
                        f"<D:displayname>{cal.name}</D:displayname>"
                        f"<C:supported-calendar-component-set>{comps}</C:supported-calendar-component-set>"
                        + privs,
                    )
                )
            items.append(
                entry(
                    "/123456/calendars/inbox/",
                    "<D:resourcetype><D:collection/><C:schedule-inbox/></D:resourcetype>",
                )
            )
            return ms(
                entry(self.home_path, "<D:resourcetype><D:collection/></D:resourcetype>"), *items
            )
        cal = self.calendar_at(path)
        if cal is None:
            return httpx.Response(404)
        if "getctag" in body:
            return ms(entry(cal.path, f"<CS:getctag>ctag-{cal.ctag}</CS:getctag>"))
        if "getetag" in body and path.rstrip("/") == cal.path.rstrip("/"):
            return ms(
                *(
                    entry(f"{cal.path}{n}", f'<D:getetag>"{e}"</D:getetag>')
                    for n, (e, _) in cal.events.items()
                )
            )
        if "getetag" in body:
            name = path[len(cal.path) :]
            if name in cal.events:
                return ms(entry(path, f'<D:getetag>"{cal.events[name][0]}"</D:getetag>'))
            return httpx.Response(404)
        return ms(entry(path, ""))


def _x(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
