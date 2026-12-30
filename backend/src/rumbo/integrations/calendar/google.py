"""Google Calendar adapter: OAuth 2.0 (code flow with PKCE) and Calendar v3 over httpx.

No Google SDK. Never logs or raises tokens, the client secret, codes, Authorization headers,
response bodies or URLs: failures become the generic errors of base.py.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import secrets
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any
from urllib.parse import quote, urlencode
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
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

log = logging.getLogger(__name__)
# httpx logs every request URL at INFO and httpcore at DEBUG; calendar URLs carry the account's
# principal id, so both stay at WARNING (same as the other adapters).
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"  # noqa: S105
API_BASE = "https://www.googleapis.com/calendar/v3"
SCOPES = (
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
)
# Refresh this long before the access token expires.
REFRESH_MARGIN = timedelta(seconds=60)
TIMEOUT = 15.0
PAGE_SIZE = 250
_RATE_REASONS = {"rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"}
_AUTH_REASONS = {"insufficientPermissions", "authError"}

Clock = Callable[[], datetime]


def new_code_verifier() -> str:
    """A PKCE code verifier (43 URL-safe characters)."""
    return secrets.token_urlsafe(32)


def code_challenge(verifier: str) -> str:
    """The S256 PKCE challenge of a verifier."""
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


@dataclass
class GoogleTokens:
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    expires_at: datetime
    scope: str = ""

    def __repr__(self) -> str:
        return f"GoogleTokens(expires_at={self.expires_at.isoformat()})"


TokensCallback = Callable[[GoogleTokens], Awaitable[None]]


def _retry_after(response: httpx.Response) -> float | None:
    raw = response.headers.get("Retry-After")
    if raw is None:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        return None


def _error_reason(response: httpx.Response) -> str | None:
    try:
        errors = response.json()["error"]["errors"]
        return str(errors[0]["reason"])
    except ValueError, KeyError, IndexError, TypeError:
        return None


def _raise_for_status(response: httpx.Response, *, gone: type[CalendarError] = NotFound) -> None:
    """Map a non-2xx answer to the neutral errors; 401 is handled by the caller."""
    status = response.status_code
    if status < 400:
        return
    if status == 401:
        raise AuthRevoked("calendar access was revoked")
    if status == 403:
        reason = _error_reason(response)
        if reason in _RATE_REASONS:
            raise RateLimited(_retry_after(response))
        if reason in _AUTH_REASONS:
            raise AuthRevoked("calendar access was revoked")
        raise Forbidden("calendar request was refused")
    if status == 404:
        raise NotFound("calendar or event not found")
    if status == 410:
        raise gone("calendar event is gone")
    if status in (409, 412):
        raise PreconditionFailed("calendar event changed remotely")
    if status == 429:
        raise RateLimited(_retry_after(response))
    if status >= 500:
        raise CalendarUnavailable("calendar provider unavailable")
    raise CalendarError(f"calendar request failed ({status})")


class GoogleOAuth:
    """Authorization URL, code exchange and refresh for one configured OAuth client."""

    def __init__(
        self,
        client_id: str,
        client_secret: SecretStr,
        redirect_url: str,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Clock = lambda: datetime.now(UTC),
    ) -> None:
        self._client_id = client_id
        self._client_secret = client_secret
        self._redirect_url = redirect_url
        self._transport = transport
        self._clock = clock

    def authorization_url(self, state: str, code_verifier: str) -> str:
        params = {
            "client_id": self._client_id,
            "redirect_uri": self._redirect_url,
            "response_type": "code",
            "scope": " ".join(SCOPES),
            "state": state,
            "code_challenge": code_challenge(code_verifier),
            "code_challenge_method": "S256",
            "access_type": "offline",
            "prompt": "consent",
        }
        return f"{AUTH_URL}?{urlencode(params)}"

    async def exchange_code(self, code: str, code_verifier: str) -> GoogleTokens:
        data = await self._token_request(
            {
                "grant_type": "authorization_code",
                "code": code,
                "code_verifier": code_verifier,
                "redirect_uri": self._redirect_url,
            }
        )
        refresh = data.get("refresh_token")
        if not isinstance(refresh, str) or not refresh:
            raise CalendarError("calendar authorization returned no refresh token")
        return self._tokens(data, refresh)

    async def refresh(self, tokens: GoogleTokens) -> GoogleTokens:
        data = await self._token_request(
            {"grant_type": "refresh_token", "refresh_token": tokens.refresh_token}
        )
        # Google keeps the refresh token unless it rotates one.
        new_refresh = data.get("refresh_token")
        return self._tokens(
            data,
            new_refresh if isinstance(new_refresh, str) and new_refresh else tokens.refresh_token,
        )

    def _tokens(self, data: dict[str, Any], refresh_token: str) -> GoogleTokens:
        access = data.get("access_token")
        if not isinstance(access, str) or not access:
            raise CalendarError("calendar authorization returned no access token")
        try:
            lifetime = int(data.get("expires_in", 3600))
        except TypeError, ValueError:
            lifetime = 3600
        return GoogleTokens(
            access_token=access,
            refresh_token=refresh_token,
            expires_at=self._clock() + timedelta(seconds=lifetime),
            scope=str(data.get("scope", "")),
        )

    async def _token_request(self, form: dict[str, str]) -> dict[str, Any]:
        body = {
            **form,
            "client_id": self._client_id,
            "client_secret": self._client_secret.get_secret_value(),
        }
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=TIMEOUT) as client:
                response = await client.post(TOKEN_URL, data=body)
        except httpx.HTTPError:
            raise CalendarUnavailable("calendar provider unreachable") from None
        if response.status_code >= 400:
            try:
                error = response.json().get("error")
            except ValueError:
                error = None
            if error == "invalid_grant":
                raise AuthRevoked("calendar authorization is no longer valid")
            if response.status_code == 429:
                raise RateLimited(_retry_after(response))
            if response.status_code >= 500:
                raise CalendarUnavailable("calendar provider unavailable")
            raise CalendarError("calendar authorization failed")
        try:
            data = response.json()
        except ValueError:
            raise CalendarError("calendar authorization failed") from None
        if not isinstance(data, dict):
            raise CalendarError("calendar authorization failed")
        return data


def _zone(name: str | None) -> ZoneInfo | None:
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError, ValueError:
        return None


def _zone_name(value: datetime, explicit: str | None) -> str:
    if explicit:
        return explicit
    key = getattr(value.tzinfo, "key", None)
    if isinstance(key, str):
        return key
    if value.utcoffset() == timedelta(0):
        return "UTC"
    raise CalendarError("a timed event needs an IANA time zone")


def _time_body(value: datetime | date, zone: str | None) -> dict[str, Any]:
    """Google start/end object; the other key is nulled so a PATCH switches kind cleanly."""
    if isinstance(value, datetime):
        return {
            "dateTime": value.isoformat(),
            "timeZone": _zone_name(value, zone),
            "date": None,
        }
    return {"date": value.isoformat(), "dateTime": None, "timeZone": None}


def event_body(event: CalendarEvent) -> dict[str, Any]:
    body: dict[str, Any] = {
        "summary": event.title,
        "description": event.description or "",
        "location": event.location or "",
        "start": _time_body(event.start, event.tz),
        "end": _time_body(event.end, event.end_tz or event.tz),
    }
    if event.rumbo_id is not None:
        body["extendedProperties"] = {"private": {"rumbo_id": event.rumbo_id}}
    return body


def _parse_time(raw: dict[str, Any]) -> tuple[datetime | date, str | None]:
    zone = raw.get("timeZone")
    zone = zone if isinstance(zone, str) else None
    if "dateTime" in raw:
        value = datetime.fromisoformat(str(raw["dateTime"]))
        if value.tzinfo is None:
            value = value.replace(tzinfo=_zone(zone) or UTC)
        elif (info := _zone(zone)) is not None:
            value = value.astimezone(info)
        return value, zone
    return date.fromisoformat(str(raw["date"])), None


def parse_event(item: dict[str, Any]) -> CalendarEvent | None:
    """A remote event, or None when it cannot be represented (malformed or cancelled)."""
    try:
        start, tz = _parse_time(item["start"])
        end, end_tz = _parse_time(item["end"])
        private = (item.get("extendedProperties") or {}).get("private") or {}
        rumbo_id = private.get("rumbo_id")
        return CalendarEvent(
            title=str(item.get("summary", "")),
            start=start,
            end=end,
            rumbo_id=rumbo_id if isinstance(rumbo_id, str) and rumbo_id else None,
            description=item.get("description") or None,
            location=item.get("location") or None,
            tz=tz,
            end_tz=end_tz if end_tz != tz else None,
            remote_id=str(item["id"]),
            etag=item.get("etag"),
        )
    except KeyError, ValueError, TypeError:
        return None


class GoogleCalendarProvider:
    """CalendarProvider over the Calendar v3 REST API for one connected account."""

    def __init__(
        self,
        oauth: GoogleOAuth,
        tokens: GoogleTokens,
        *,
        on_tokens: TokensCallback | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Clock = lambda: datetime.now(UTC),
    ) -> None:
        self._oauth = oauth
        self._tokens = tokens
        self._on_tokens = on_tokens
        self._clock = clock
        self._transport = transport
        self._client = httpx.AsyncClient(
            base_url=API_BASE, transport=transport, timeout=TIMEOUT, follow_redirects=False
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    # -- transport ---------------------------------------------------------------------

    async def _refresh(self) -> None:
        self._tokens = await self._oauth.refresh(self._tokens)
        if self._on_tokens is not None:
            await self._on_tokens(self._tokens)

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        gone: type[CalendarError] = NotFound,
    ) -> httpx.Response:
        if self._tokens.expires_at - REFRESH_MARGIN <= self._clock():
            await self._refresh()
        refreshed = False
        while True:
            all_headers = {
                **(headers or {}),
                "Authorization": f"Bearer {self._tokens.access_token}",
            }
            try:
                response = await self._client.request(
                    method, path, params=params, json=json, headers=all_headers
                )
            except httpx.HTTPError:
                raise CalendarUnavailable("calendar provider unreachable") from None
            if response.status_code == 401 and not refreshed:
                refreshed = True
                await self._refresh()
                continue
            log.debug("calendar request answered %s", response.status_code)
            _raise_for_status(response, gone=gone)
            return response

    # -- CalendarProvider --------------------------------------------------------------

    async def list_calendars(self) -> list[CalendarInfo]:
        calendars: list[CalendarInfo] = []
        page: str | None = None
        while True:
            params: dict[str, Any] = {"minAccessRole": "reader", "maxResults": 250}
            if page:
                params["pageToken"] = page
            data = (await self._request("GET", "/users/me/calendarList", params=params)).json()
            for item in data.get("items", []):
                calendars.append(
                    CalendarInfo(
                        id=str(item["id"]),
                        name=str(item.get("summaryOverride") or item.get("summary") or item["id"]),
                        primary=bool(item.get("primary")),
                        writable=item.get("accessRole") in ("owner", "writer"),
                        timezone=item.get("timeZone"),
                    )
                )
            page = data.get("nextPageToken")
            if not page:
                break
        calendars.sort(key=lambda c: not c.primary)
        return calendars

    @staticmethod
    def _events_path(calendar_id: str, remote_id: str | None = None) -> str:
        path = f"/calendars/{quote(calendar_id, safe='')}/events"
        return f"{path}/{quote(remote_id, safe='')}" if remote_id else path

    async def create_event(self, calendar_id: str, event: CalendarEvent) -> CalendarEvent:
        response = await self._request(
            "POST", self._events_path(calendar_id), json=event_body(event)
        )
        return self._parsed(response.json())

    async def update_event(
        self, calendar_id: str, remote_id: str, event: CalendarEvent, etag: str | None
    ) -> CalendarEvent:
        headers = {"If-Match": etag} if etag else None
        response = await self._request(
            "PATCH",
            self._events_path(calendar_id, remote_id),
            json=event_body(event),
            headers=headers,
        )
        return self._parsed(response.json())

    async def delete_event(self, calendar_id: str, remote_id: str, etag: str | None = None) -> None:
        headers = {"If-Match": etag} if etag else None
        try:
            await self._request(
                "DELETE", self._events_path(calendar_id, remote_id), headers=headers
            )
        except NotFound:
            return

    async def get_event(self, calendar_id: str, remote_id: str) -> CalendarEvent:
        response = await self._request("GET", self._events_path(calendar_id, remote_id))
        item = response.json()
        if item.get("status") == "cancelled":
            raise NotFound("calendar event not found")
        return self._parsed(item)

    async def find_by_rumbo_id(self, calendar_id: str, rumbo_id: str) -> CalendarEvent | None:
        response = await self._request(
            "GET",
            self._events_path(calendar_id),
            params={"privateExtendedProperty": f"rumbo_id={rumbo_id}", "maxResults": 5},
        )
        for item in response.json().get("items", []):
            if item.get("status") == "cancelled":
                continue
            event = parse_event(item)
            if event is not None and event.rumbo_id == rumbo_id:
                return event
        return None

    async def list_changes(self, calendar_id: str, sync_token: str | None) -> ChangeSet:
        changed: list[CalendarEvent] = []
        deleted: list[str] = []
        page: str | None = None
        while True:
            params: dict[str, Any] = {"maxResults": PAGE_SIZE, "singleEvents": "false"}
            if sync_token:
                params["syncToken"] = sync_token
                params["showDeleted"] = "true"
            if page:
                params["pageToken"] = page
            response = await self._request(
                "GET", self._events_path(calendar_id), params=params, gone=FullResyncRequired
            )
            data = response.json()
            for item in data.get("items", []):
                if item.get("status") == "cancelled":
                    if sync_token and "id" in item:
                        deleted.append(str(item["id"]))
                    continue
                event = parse_event(item)
                if event is not None and event.rumbo_id is not None:
                    changed.append(event)
            page = data.get("nextPageToken")
            if not page:
                return ChangeSet(
                    changed=changed,
                    deleted=deleted,
                    next_token=data.get("nextSyncToken"),
                    full=sync_token is None,
                )

    @staticmethod
    def _parsed(item: dict[str, Any]) -> CalendarEvent:
        event = parse_event(item)
        if event is None:
            raise CalendarError("calendar provider returned an unreadable event")
        return event
