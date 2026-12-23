"""opentransportdata.swiss adapter (Switzerland), OJP 2.0 over XML.

`OJPStopEventRequest` on the departure stop (with onward calls and real-time data), matched by
`Service/TrainNumber` and `OperatingDayRef` (the number alone: OJP's published name carries the
line, e.g. "IR 15", not the train number, so the category of "IR 1718" is not compared). A
station name without a UIC id is first resolved with an `OJPLocationInformationRequest`.

Derived: scheduled/expected departure and platform from `ThisCall`; arrival time and platform
from the onward call at the destination (matched by stop id, else by name), so no second
request is needed; cancelled (`Service/Cancelled`), diverted (`Service/Deviation`), delay
(arrival delay when known, else departure delay), `scheduled` when no estimate exists,
`departed`/`arrived` from the clock. Fields the response does not carry stay None.
Without a `scheduled_departure` hint the adapter pages through the service day (up to 8
requests of 50 events); with a hint it reads one page starting just before it.
"""

import logging
import xml.etree.ElementTree as ET
from datetime import UTC, datetime, time, timedelta
from xml.sax.saxutils import escape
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

URL = "https://api.opentransportdata.swiss/ojp20"
ZURICH = ZoneInfo("Europe/Zurich")
OPERATING_DAY_TOLERANCE = timedelta(minutes=5)
SAME_DAY_TOLERANCE = timedelta(hours=3)
PAGE_SIZE = 50
MAX_PAGES = 8
MAX_EVENTS = 200

_NS = 'xmlns="http://www.vdv.de/ojp" xmlns:siri="http://www.siri.org.uk/siri" version="2.0"'


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _child(el: ET.Element | None, *names: str) -> ET.Element | None:
    """First descendant path by local names, namespace-agnostic."""
    cur = el
    for name in names:
        if cur is None:
            return None
        cur = next((c for c in cur if _local(c.tag) == name), None)
    return cur


def _text(el: ET.Element | None, *names: str) -> str | None:
    node = _child(el, *names)
    if node is None:
        return None
    # `<X><Text>..</Text></X>` or `<X>..</X>`
    inner = next((c for c in node if _local(c.tag) == "Text"), None)
    value = (inner if inner is not None else node).text
    return value.strip() if value and value.strip() else None


def _time(el: ET.Element | None, *names: str) -> datetime | None:
    value = _text(el, *names)
    if value is None:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def _delay(scheduled: datetime | None, expected: datetime | None) -> int | None:
    if scheduled is None or expected is None:
        return None
    return round((expected - scheduled).total_seconds() / 60)


class _Call:
    def __init__(self, call: ET.Element, leg: str) -> None:  # leg: ServiceDeparture/Arrival
        self.stop_id = _text(call, "StopPointRef")
        self.stop_name = _text(call, "StopPointName")
        self.scheduled = _time(call, leg, "TimetabledTime")
        estimated = _time(call, leg, "EstimatedTime")
        self.expected = estimated or self.scheduled
        self.realtime = estimated is not None
        planned_q = clean_platform(_text(call, "PlannedQuay"))
        estimated_q = clean_platform(_text(call, "EstimatedQuay"))
        self.platform = estimated_q or planned_q
        self.platform_changed = estimated_q is not None and estimated_q != planned_q


class SwissOjpSource:
    provider: Provider = "sbb"

    def __init__(
        self,
        api_key: str | None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        now: Clock | None = None,
    ) -> None:
        self._api_key = api_key
        self.configured = bool(api_key)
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
                return await self._lookup(client, query, parsed[1])
        except StopFetch as stop:
            return stop.result

    # -- lookup ------------------------------------------------------------------------

    async def _post(self, client: httpx.AsyncClient, body: str) -> ET.Element:
        if self._api_key is None:
            raise StopFetch(TransportOff(self.provider))
        data = await request_bytes(
            client,
            self.provider,
            "POST",
            URL,
            headers={
                "Authorization": f"Bearer {self._api_key}",
                "Content-Type": "application/xml",
                "Accept": "application/xml",
            },
            content=body.encode(),
        )
        if data is None:  # only with missing_ok, which is not set here
            raise StopFetch(TransportNotFound(self.provider))
        return parse_xml(self.provider, data)

    def _envelope(self, inner: str) -> str:
        stamp = self._now().astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        return (
            f'<?xml version="1.0" encoding="UTF-8"?><OJP {_NS}><OJPRequest><siri:ServiceRequest>'
            f"<siri:RequestTimestamp>{stamp}</siri:RequestTimestamp>"
            f"<siri:RequestorRef>rumbo</siri:RequestorRef>{inner}"
            "</siri:ServiceRequest></OJPRequest></OJP>"
        )

    async def _stop_id(self, client: httpx.AsyncClient, given: str | None, name: str) -> str:
        if given is not None and given.isdigit():
            return given
        stamp = self._now().astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        root = await self._post(
            client,
            self._envelope(
                "<OJPLocationInformationRequest>"
                f"<siri:RequestTimestamp>{stamp}</siri:RequestTimestamp>"
                f"<InitialInput><Name>{escape(name.strip())}</Name></InitialInput>"
                "<Restrictions><Type>stop</Type><NumberOfResults>5</NumberOfResults></Restrictions>"
                "</OJPLocationInformationRequest>"
            ),
        )
        found: list[tuple[str, str]] = []
        for place in root.iter():
            if _local(place.tag) == "StopPlace":
                ref = _text(place, "StopPlaceRef")
                if ref and ref.isdigit():
                    found.append((ref, _text(place, "StopPlaceName") or ""))
        if not found:
            raise StopFetch(TransportNotFound(self.provider, "unknown_station"))
        for ref, n in found:
            if n.casefold() == name.strip().casefold():
                return ref
        return found[0][0]

    async def _lookup(
        self, client: httpx.AsyncClient, query: TrainQuery, number: str
    ) -> TransportResult:
        origin = await self._stop_id(client, query.origin_id, query.origin_name)
        if query.scheduled_departure is not None:
            start = query.scheduled_departure.astimezone(UTC) - timedelta(minutes=10)
            pages = 1
        else:
            start = datetime.combine(query.service_date, time(0, 0), tzinfo=ZURICH).astimezone(UTC)
            pages = MAX_PAGES
        day_end = datetime.combine(
            query.service_date + timedelta(days=1), time(0, 0), tzinfo=ZURICH
        ).astimezone(UTC)

        for _ in range(pages):
            events = await self._stop_events(client, origin, start)
            for event in events:
                status = self._status_for(event, query, number)
                if status is not None:
                    return status
            last = max((t for e in events if (t := self._departure_time(e))), default=None)
            if last is None or last >= day_end or last <= start:
                break
            start = last + timedelta(minutes=1)
        raise StopFetch(TransportNotFound(self.provider))

    async def _stop_events(
        self, client: httpx.AsyncClient, stop_id: str, start: datetime
    ) -> list[ET.Element]:
        stamp = self._now().astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        when = start.strftime("%Y-%m-%dT%H:%M:%SZ")
        root = await self._post(
            client,
            self._envelope(
                "<OJPStopEventRequest>"
                f"<siri:RequestTimestamp>{stamp}</siri:RequestTimestamp>"
                f"<Location><PlaceRef><siri:StopPointRef>{escape(stop_id)}</siri:StopPointRef>"
                f"</PlaceRef><DepArrTime>{when}</DepArrTime></Location>"
                f"<Params><NumberOfResults>{PAGE_SIZE}</NumberOfResults>"
                "<StopEventType>departure</StopEventType>"
                "<IncludeOnwardCalls>true</IncludeOnwardCalls>"
                "<IncludeRealtimeData>true</IncludeRealtimeData></Params>"
                "</OJPStopEventRequest>"
            ),
        )
        events = [e for e in root.iter() if _local(e.tag) == "StopEvent"]
        return events[:MAX_EVENTS]

    @staticmethod
    def _departure_time(event: ET.Element) -> datetime | None:
        return _time(_child(event, "ThisCall", "CallAtStop"), "ServiceDeparture", "TimetabledTime")

    @staticmethod
    def _operating_day_matches(
        service: ET.Element, this_call: ET.Element, query: TrainQuery
    ) -> bool:
        day = _text(service, "OperatingDayRef")
        if day == query.service_date.isoformat():
            # With a departure hint the timetabled departure must still be near it (a booked
            # time may be a few minutes off), so the same number a day later is not taken.
            hint = query.scheduled_departure
            if hint is None:
                return True
            timetabled = _time(this_call, "ServiceDeparture", "TimetabledTime")
            return timetabled is None or abs(timetabled - hint) <= SAME_DAY_TOLERANCE
        # A run that began before midnight keeps the previous operating day at later stops.
        # Only trusted with a departure hint that the timetabled departure matches closely.
        hint = query.scheduled_departure
        if hint is None or day != (query.service_date - timedelta(days=1)).isoformat():
            return False
        timetabled = _time(this_call, "ServiceDeparture", "TimetabledTime")
        return timetabled is not None and abs(timetabled - hint) <= OPERATING_DAY_TOLERANCE

    def _status_for(
        self, event: ET.Element, query: TrainQuery, number: str
    ) -> TransportStatus | None:
        service = _child(event, "Service")
        if service is None:
            return None
        train = (_text(service, "TrainNumber") or "").lstrip("0")
        if train != number.lstrip("0"):
            return None
        this_call = _child(event, "ThisCall", "CallAtStop")
        if this_call is None:
            return None
        if not self._operating_day_matches(service, this_call, query):
            return None
        dep = _Call(this_call, "ServiceDeparture")
        arr = self._destination_call(event, query)

        cancelled = (_text(service, "Cancelled") or "").lower() == "true"
        diverted = (_text(service, "Deviation") or "").lower() == "true"
        realtime = dep.realtime or (arr is not None and arr.realtime)
        if arr is not None and arr.realtime:
            delay = _delay(arr.scheduled, arr.expected)
        elif dep.realtime:
            delay = _delay(dep.scheduled, dep.expected)
        else:
            delay = None
        state = derive_state(
            cancelled=cancelled,
            diverted=diverted,
            realtime=realtime,
            delay_minutes=delay,
            expected_departure=dep.expected,
            expected_arrival=arr.expected if arr is not None else None,
            now=self._now(),
        )
        return TransportStatus(
            provider=self.provider,
            status=state,
            scheduled_departure=dep.scheduled,
            expected_departure=dep.expected,
            scheduled_arrival=arr.scheduled if arr is not None else None,
            expected_arrival=arr.expected if arr is not None else None,
            departure_platform=dep.platform,
            arrival_platform=arr.platform if arr is not None else None,
            departure_platform_changed=dep.platform_changed,
            platform_changed=dep.platform_changed or (arr is not None and arr.platform_changed),
            delay_minutes=delay,
        )

    @staticmethod
    def _destination_call(event: ET.Element, query: TrainQuery) -> _Call | None:
        wanted_name = query.destination_name.strip().casefold()
        for onward in event:
            if _local(onward.tag) != "OnwardCall":
                continue
            call_el = _child(onward, "CallAtStop")
            if call_el is None:
                continue
            call = _Call(call_el, "ServiceArrival")
            by_id = query.destination_id is not None and call.stop_id == query.destination_id
            by_name = bool(call.stop_name) and (call.stop_name or "").casefold() == wanted_name
            if by_id or by_name:
                return call
        return None
