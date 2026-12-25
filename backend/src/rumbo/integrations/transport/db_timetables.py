"""DB API Marketplace "Timetables" adapter (Germany).

Flow: station name -> EVA (`/station/{pattern}`, skipped when an EVA id is given); planned
data for the departure station (`/plan/{eva}/{yyMMdd}/{HH}`, one hour of the board); real-time
changes (`/fchg/{eva}`, all known changes of the station). The train is matched by category +
number (`<tl c n>`); changes are joined to the plan by the stop id.

Derived: scheduled/expected departure, departure platform (changed platform wins, flagged),
cancelled (event status "c"), diverted (a changed path `cpth`), delay (arrival delay when the
arrival side is known, else departure delay), `scheduled` when the station has no real-time
entry for the stop, `departed`/`arrived` from the clock.

Arrival side: only filled when the query carries `scheduled_arrival` (its hour selects the
destination board to read); otherwise arrival fields stay None. The departure stop's own `ar`
is the arrival at the *origin*, so it is never used as the destination arrival.
Without a `scheduled_departure` hint the adapter scans the service day hour by hour (up to 24
`/plan` calls) and stops at the first hit; with a hint it reads that one hour.
Times are German local time (Europe/Berlin).
"""

import logging
import xml.etree.ElementTree as ET
from datetime import datetime
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx

from rumbo.integrations.transport._common import (
    Clock,
    clean_platform,
    make_client,
    parse_xml,
    request_bytes,
    system_now,
)
from rumbo.integrations.transport.base import (
    Provider,
    StopFetch,
    TrainQuery,
    TransportNotFound,
    TransportOff,
    TransportResult,
    TransportStatus,
    derive_state,
    split_train_number,
)

logger = logging.getLogger(__name__)

BASE_URL = "https://apis.deutschebahn.com/db-api-marketplace/apis/timetables/v1"
BERLIN = ZoneInfo("Europe/Berlin")
MAX_STATIONS = 50


def _parse_time(value: str | None) -> datetime | None:
    """DB time `yyMMddHHmm` (Berlin local) -> aware datetime."""
    if value is None or len(value) != 10 or not value.isdigit():
        return None
    try:
        return datetime(
            2000 + int(value[0:2]),
            int(value[2:4]),
            int(value[4:6]),
            int(value[6:8]),
            int(value[8:10]),
            tzinfo=BERLIN,
        )
    except ValueError:
        return None


def _delay(scheduled: datetime | None, expected: datetime | None) -> int | None:
    if scheduled is None or expected is None:
        return None
    return round((expected - scheduled).total_seconds() / 60)


class _Event:
    """One `<ar>`/`<dp>` joined with its change, if any."""

    def __init__(self, planned: ET.Element, change: ET.Element | None) -> None:
        self.scheduled = _parse_time(planned.get("pt"))
        changed_time = _parse_time(change.get("ct")) if change is not None else None
        self.expected = changed_time or self.scheduled
        planned_platform = clean_platform(planned.get("pp"))
        changed_platform = clean_platform(change.get("cp")) if change is not None else None
        self.platform = changed_platform or planned_platform
        self.platform_changed = (
            changed_platform is not None and changed_platform != planned_platform
        )
        self.cancelled = change is not None and change.get("cs") == "c"
        self.diverted = change is not None and bool(change.get("cpth"))
        self.realtime = change is not None


class DbTimetablesSource:
    provider: Provider = "db"

    def __init__(
        self,
        client_id: str | None,
        api_key: str | None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        now: Clock | None = None,
    ) -> None:
        self._client_id = client_id
        self._api_key = api_key
        self.configured = bool(client_id and api_key)
        self._transport = transport
        self._now = now or system_now

    async def fetch(self, query: TrainQuery) -> TransportResult:
        if not self.configured:
            return TransportOff(self.provider)
        parsed = split_train_number(query.train_number)
        if parsed is None:
            return TransportNotFound(self.provider, "unparseable_train_number")
        try:
            async with make_client(self._transport) as client:
                return await self._lookup(client, query, *parsed)
        except StopFetch as stop:
            return stop.result

    # -- lookup ------------------------------------------------------------------------

    async def _lookup(
        self, client: httpx.AsyncClient, query: TrainQuery, category: str | None, number: str
    ) -> TransportResult:
        origin_eva = await self._eva(client, query.origin_id, query.origin_name)
        dep_event, dep_id = await self._find_departure(client, query, origin_eva, category, number)
        arr_event = await self._find_arrival(client, query, category, number, dep_id)

        cancelled = dep_event.cancelled or (arr_event is not None and arr_event.cancelled)
        diverted = dep_event.diverted or (arr_event is not None and arr_event.diverted)
        realtime = dep_event.realtime or (arr_event is not None and arr_event.realtime)
        if arr_event is not None and arr_event.realtime:
            delay = _delay(arr_event.scheduled, arr_event.expected)
        else:
            delay = _delay(dep_event.scheduled, dep_event.expected) if dep_event.realtime else None
        state = derive_state(
            cancelled=cancelled,
            diverted=diverted,
            realtime=realtime,
            delay_minutes=delay,
            expected_departure=dep_event.expected,
            expected_arrival=arr_event.expected if arr_event is not None else None,
            now=self._now(),
        )
        return TransportStatus(
            provider=self.provider,
            status=state,
            scheduled_departure=dep_event.scheduled,
            expected_departure=dep_event.expected,
            scheduled_arrival=arr_event.scheduled if arr_event is not None else None,
            expected_arrival=arr_event.expected if arr_event is not None else None,
            departure_platform=dep_event.platform,
            arrival_platform=arr_event.platform if arr_event is not None else None,
            departure_platform_changed=dep_event.platform_changed,
            platform_changed=dep_event.platform_changed
            or (arr_event is not None and arr_event.platform_changed),
            delay_minutes=delay,
        )

    async def _get(
        self, client: httpx.AsyncClient, path: str, *, missing_ok: bool = False
    ) -> ET.Element | None:
        if self._client_id is None or self._api_key is None:
            raise StopFetch(TransportOff(self.provider))
        body = await request_bytes(
            client,
            self.provider,
            "GET",
            BASE_URL + path,
            headers={
                "DB-Client-Id": self._client_id,
                "DB-Api-Key": self._api_key,
                "Accept": "application/xml",
            },
            missing_ok=missing_ok,
        )
        return None if body is None else parse_xml(self.provider, body)

    async def _eva(self, client: httpx.AsyncClient, given: str | None, name: str) -> str:
        if given is not None and given.isdigit():
            return given
        root = await self._get(client, f"/station/{quote(name.strip(), safe='')}", missing_ok=True)
        if root is None:
            raise StopFetch(TransportNotFound(self.provider, "unknown_station"))
        stations = [
            (s.get("eva") or "", s.get("name") or "")
            for s in list(root.iter("station"))[:MAX_STATIONS]
        ]
        stations = [(eva, n) for eva, n in stations if eva.isdigit()]
        if not stations:
            raise StopFetch(TransportNotFound(self.provider, "unknown_station"))
        for eva, n in stations:
            if n.casefold() == name.strip().casefold():
                return eva
        return stations[0][0]

    @staticmethod
    def _matches(s: ET.Element, category: str | None, number: str) -> bool:
        tl = s.find("tl")
        if tl is None:
            return False
        n = (tl.get("n") or "").lstrip("0")
        if n != number.lstrip("0"):
            return False
        return category is None or (tl.get("c") or "").upper() == category

    async def _changes(self, client: httpx.AsyncClient, eva: str) -> dict[str, ET.Element]:
        root = await self._get(client, f"/fchg/{eva}", missing_ok=True)
        if root is None:
            return {}
        return {sid: s for s in root.iter("s") if (sid := s.get("id"))}

    async def _find_departure(
        self,
        client: httpx.AsyncClient,
        query: TrainQuery,
        eva: str,
        category: str | None,
        number: str,
    ) -> tuple[_Event, str]:
        if query.scheduled_departure is not None:
            local = query.scheduled_departure.astimezone(BERLIN)
            slots = [(local.date(), local.hour)]
        else:
            slots = [(query.service_date, h) for h in range(24)]
        for day, hour in slots:
            plan = await self._get(client, f"/plan/{eva}/{day:%y%m%d}/{hour:02d}", missing_ok=True)
            if plan is None:
                continue
            for s in plan.iter("s"):
                dp = s.find("dp")
                sid = s.get("id")
                if dp is None or not sid or not self._matches(s, category, number):
                    continue
                changes = await self._changes(client, eva)
                change_s = changes.get(sid)
                return _Event(dp, change_s.find("dp") if change_s is not None else None), sid
        raise StopFetch(TransportNotFound(self.provider))

    async def _find_arrival(
        self,
        client: httpx.AsyncClient,
        query: TrainQuery,
        category: str | None,
        number: str,
        dep_id: str,
    ) -> _Event | None:
        if query.scheduled_arrival is None:
            return None
        try:
            eva = await self._eva(client, query.destination_id, query.destination_name)
            local = query.scheduled_arrival.astimezone(BERLIN)
            plan = await self._get(
                client, f"/plan/{eva}/{local:%y%m%d}/{local.hour:02d}", missing_ok=True
            )
            if plan is None:
                return None
            candidates = [
                s
                for s in plan.iter("s")
                if s.find("ar") is not None and s.get("id") and self._matches(s, category, number)
            ]
            if not candidates:
                return None
            trip = dep_id.rsplit("-", 1)[0]
            chosen = next(
                (s for s in candidates if (s.get("id") or "").startswith(trip)), candidates[0]
            )
            ar = chosen.find("ar")
            if ar is None:
                return None
            changes = await self._changes(client, eva)
            change_s = changes.get(chosen.get("id") or "")
            return _Event(ar, change_s.find("ar") if change_s is not None else None)
        except StopFetch as stop:
            # Arrival is best-effort: a missing destination or train leaves it None.
            if isinstance(stop.result, TransportNotFound):
                return None
            raise
