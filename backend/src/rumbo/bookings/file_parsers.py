"""Booking drafts from Wallet passes (.pkpass) and calendar files (.ics), no AI.

Pure functions: no database, no network, no LLM. Both parsers return drafts that went through the
same `validate_draft` path as email extraction, so the shape is identical (docs/AI_FLOW.md
section 4). A file that cannot be read at all raises `FileUnreadable`.

The input is untrusted. A .pkpass is a zip that is read in memory only: nothing is extracted, no
entry name is used as a path, only `pass.json` at the archive root is opened, and every read is
bounded by the bytes actually decompressed (never by the declared size). The pass signature and
manifest are not checked: the data only pre-fills a draft the user reviews. .ics text is plain
data: no HTML, control characters stripped, sizes and event counts capped.
"""

import io
import json
import re
import struct
import zipfile
import zlib
from datetime import date, datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from rumbo.bookings.extraction import _clean_line, _Reject, validate_draft
from rumbo.bookings.extraction_schemas import BookingDraft, DetailItem, ExtractedBooking, NoteCode

MAX_PKPASS_BYTES = 10 * 1024 * 1024  # whole archive
MAX_ZIP_ENTRIES = 100
MAX_PASS_JSON_BYTES = 256 * 1024  # decompressed, counted while reading
MAX_CENTRAL_DIRECTORY = MAX_ZIP_ENTRIES * 1024  # bytes, checked before zipfile parses it
MAX_ICS_BYTES = 512 * 1024  # raw and unfolded
MAX_ICS_LINE = 8_000
MAX_VEVENTS = 20
MAX_ICS_DEPTH = 10
MAX_REFERENCE = 100
MAX_BARCODE_REFERENCE = 40  # longer barcode messages are payloads, not references
_SHORT = 100
_TEXT = 200
_NOTE = 1000

_ENTRY = "pass.json"
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]")


class FileUnreadable(Exception):
    """The file is not a readable pass or calendar. `reason` is a fixed code, never file content."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class FileBooking(ExtractedBooking):
    """An `ExtractedBooking` that also keeps the IANA zone of the file (None = unknown)."""

    timezone: str | None = None


def _text(value: object, limit: int) -> str | None:
    """Plain single-line text: control characters stripped, whitespace collapsed, capped."""
    if isinstance(value, bool) or not isinstance(value, str | int | float):
        return None
    # truncate first (generously, whitespace collapses later) so the regex never sees a huge value
    return _clean_line(_CONTROL.sub(" ", str(value)[: limit * 4]), limit) or None


def _finish(
    draft: BookingDraft,
    notes: list[NoteCode],
    zone: str | None,
    fallback: BookingDraft | None = None,
) -> FileBooking | None:
    try:
        try:
            checked = validate_draft(draft)
        except _Reject:
            if fallback is None:
                return None
            checked = validate_draft(fallback)
            notes.append(NoteCode(code="details_incomplete"))
    except _Reject:
        return None
    data = checked.model_dump()
    data["note_codes"] = [*(n.model_dump() for n in notes), *data["note_codes"]]
    return FileBooking(**data, timezone=zone)


# --- .pkpass -------------------------------------------------------------------------------


_EOCD = struct.Struct("<4s4H2LH")


def _check_directory(data: bytes) -> None:
    """Reject a huge central directory before zipfile allocates an entry for each record.

    zipfile walks the directory by its byte size, not by the entry count, so both are checked."""
    at = data.rfind(b"PK\x05\x06", max(0, len(data) - 65_535 - _EOCD.size))
    if at == -1 or at + _EOCD.size > len(data):
        raise FileUnreadable("bad_archive")
    if (
        data[max(0, at - 20) : at].startswith(b"PK\x06\x07")
        or b"PK\x06\x07" in data[max(0, at - 20) : at]
    ):
        raise FileUnreadable("bad_archive")  # a Zip64 locator: passes never need Zip64
    _, _, _, _, total, directory_size, _, _ = _EOCD.unpack_from(data, at)
    if total == 0xFFFF or directory_size == 0xFFFFFFFF:  # zip64 is not used by passes
        raise FileUnreadable("bad_archive")
    if total > MAX_ZIP_ENTRIES or directory_size > MAX_CENTRAL_DIRECTORY:
        raise FileUnreadable("too_many_entries")


def _read_pass_json(data: bytes) -> dict[str, Any]:
    if len(data) > MAX_PKPASS_BYTES:
        raise FileUnreadable("too_large")
    _check_directory(data)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos = archive.infolist()
            if len(infos) > MAX_ZIP_ENTRIES:
                raise FileUnreadable("too_many_entries")
            info = next((i for i in infos if i.filename == _ENTRY), None)
            if info is None:
                raise FileUnreadable("no_pass_json")
            if (
                info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or info.flag_bits & 0x1
            ):
                raise FileUnreadable("bad_archive")
            raw = _read_bounded(archive, info)
    except FileUnreadable:
        raise
    except zipfile.BadZipFile, RuntimeError, NotImplementedError, zlib.error, OSError, EOFError:
        raise FileUnreadable("bad_archive") from None
    try:
        parsed = json.loads(raw.decode("utf-8-sig"))
    except ValueError, RecursionError:
        raise FileUnreadable("bad_pass_json") from None
    if not isinstance(parsed, dict):
        raise FileUnreadable("bad_pass_json")
    return parsed


def _read_bounded(archive: zipfile.ZipFile, info: zipfile.ZipInfo) -> bytes:
    """Decompress one entry, stopping at the cap however large the archive claims it is.

    The decompressed-bytes cap alone bounds the work (a high ratio cannot cost more than the cap),
    and the declared compressed size is a lie we do not rely on."""
    with archive.open(info) as stream:
        raw = stream.read(MAX_PASS_JSON_BYTES + 1)
    if len(raw) > MAX_PASS_JSON_BYTES:
        raise FileUnreadable("pass_json_too_large")
    return raw


def is_pkpass(data: bytes) -> bool:
    """True if `data` is a zip with a JSON object `pass.json` at its root (bounded, in memory)."""
    try:
        _read_pass_json(data)
    except FileUnreadable:
        return False
    return True


_STYLES = ("boardingPass", "eventTicket", "coupon", "storeCard", "generic")
_FIELD_GROUPS = (
    "headerFields",
    "primaryFields",
    "secondaryFields",
    "auxiliaryFields",
    "backFields",
)
_TRANSIT = {"PKTransitTypeAir": "flight", "PKTransitTypeTrain": "train", "PKTransitTypeBus": "bus"}
_TRANSIT["PKTransitTypeBoat"] = "ferry"

_REFERENCE_KEYS = (
    "confirmationnumber",
    "confirmationcode",
    "confirmation",
    "bookingreference",
    "bookingcode",
    "bookingnumber",
    "reservationnumber",
    "reservationcode",
    "recordlocator",
    "pnr",
    "reference",
)
_KEYS: dict[str, tuple[str, ...]] = {
    "origin": ("origin", "from", "departurestation", "departureairport", "departurecity"),
    "destination": ("destination", "to", "arrivalstation", "arrivalairport", "arrivalcity"),
    "departs": ("departuretime", "departure", "departs", "boardingtime", "departuredate"),
    "arrives": ("arrivaltime", "arrival", "arrives", "arrivaldate"),
    "number": ("flightnumber", "flight", "trainnumber", "train", "busnumber", "number", "route"),
    "seat": ("seat", "seatnumber", "seats"),
    "gate": ("gate",),
    "terminal": ("terminal",),
    "platform": ("platform", "track"),
    "carriage": ("carriage", "car", "coach", "wagon"),
}


def _norm(value: object) -> str:
    return re.sub(r"[^a-z0-9]", "", str(value).lower())


def _fields(style: dict[str, Any]) -> list[tuple[str, str, Any]]:
    """(normalised key, normalised label, value) of every field of the pass style."""
    found: list[tuple[str, str, Any]] = []
    for group in _FIELD_GROUPS:
        items = style.get(group)
        if not isinstance(items, list):
            continue
        for item in items[:100]:
            if isinstance(item, dict) and "value" in item:
                found.append(
                    (_norm(item.get("key", "")), _norm(item.get("label", "")), item["value"])
                )
    return found


def _lookup(fields: list[tuple[str, str, Any]], names: tuple[str, ...], limit: int) -> str | None:
    for name in names:  # earlier names win
        for key, label, value in fields:
            if name in (key, label) and (text := _text(value, limit)):
                return text
    return None


def _aware_iso(value: object) -> str | None:
    """An ISO 8601 string with a UTC offset (W3C pass dates), else None."""
    text = _text(value, 40)
    if text is None:
        return None
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed.isoformat() if parsed.tzinfo is not None else None


def _dated(fields: list[tuple[str, str, Any]], names: tuple[str, ...]) -> str | None:
    for name in names:
        for key, label, value in fields:
            if name in (key, label) and (iso := _aware_iso(value)):
                return iso
    return None


def _barcode_reference(pass_json: dict[str, Any]) -> str | None:
    many = pass_json.get("barcodes")
    barcodes: list[Any] = [pass_json.get("barcode"), *(many[:5] if isinstance(many, list) else [])]
    for barcode in barcodes:
        message = (
            _text(barcode.get("message"), MAX_BARCODE_REFERENCE + 1)
            if isinstance(barcode, dict)
            else None
        )
        if message and len(message) <= MAX_BARCODE_REFERENCE and " " not in message:
            return message
    return None


def _item(key: str, value: str | None) -> DetailItem | None:
    return DetailItem(key=key, value=value) if value else None


def parse_pkpass(data: bytes) -> list[FileBooking]:
    """The booking of a Wallet pass (one draft), or `FileUnreadable`."""
    pass_json = _read_pass_json(data)
    style_name = next((s for s in _STYLES if isinstance(pass_json.get(s), dict)), None)
    style: dict[str, Any] = pass_json[style_name] if style_name else {}
    fields = _fields(style)
    notes: list[NoteCode] = []

    if style_name == "boardingPass":
        booking_type = _TRANSIT.get(str(style.get("transitType")), "other")
    elif style_name == "eventTicket":
        booking_type = "activity"
    else:
        booking_type = "other"

    organisation = _text(pass_json.get("organizationName"), _TEXT)
    description = _text(pass_json.get("description"), _TEXT)
    reference = _lookup(fields, _REFERENCE_KEYS, MAX_REFERENCE) or _barcode_reference(pass_json)
    starts = _dated(fields, _KEYS["departs"]) or _aware_iso(pass_json.get("relevantDate"))
    ends = _dated(fields, _KEYS["arrives"]) or _aware_iso(pass_json.get("expirationDate"))
    origin = _lookup(fields, _KEYS["origin"], _TEXT)
    destination = _lookup(fields, _KEYS["destination"], _TEXT)

    def look(name: str) -> str | None:
        return _lookup(fields, _KEYS[name], _SHORT)

    number = look("number")
    details: list[DetailItem | None] = []
    if booking_type == "flight":
        details = [
            _item("flight_number", number),
            _item("seat", look("seat")),
            _item("gate", look("gate")),
            _item("terminal", look("terminal")),
        ]
    elif booking_type == "train":
        details = [
            _item("train_number", number),
            _item("carriage", look("carriage")),
            _item("seat", look("seat")),
            _item("platform", look("platform")),
        ]
    elif booking_type == "bus":
        details = [
            _item("line", number),
            _item("seat", look("seat")),
            _item("platform", look("platform")),
        ]
    elif booking_type == "ferry":
        details = [_item("route_number", number)]
    other_note = description if description and description != organisation else None
    note_details = [_item("note", other_note)]

    def draft(kind: str, items: list[DetailItem | None]) -> BookingDraft:
        return BookingDraft(
            type=kind,
            provider=organisation or description,
            confirmation_code=reference,
            starts_at=starts,
            ends_at=ends,
            start_location=origin,
            end_location=destination,
            details=[i for i in items if i is not None],
        )

    if booking_type == "other":
        details = note_details
    result = _finish(
        draft(booking_type, details),
        notes,
        None,
        fallback=draft("other", note_details) if booking_type == "flight" else None,
    )
    if result is None:
        raise FileUnreadable("no_booking")
    return [result]


# --- .ics ----------------------------------------------------------------------------------


def _unfold(text: str) -> list[str]:
    lines: list[str] = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if len(raw) > MAX_ICS_LINE:
            raise FileUnreadable("line_too_long")
        if raw[:1] in (" ", "\t") and lines:
            lines[-1] += raw[1:]
            if len(lines[-1]) > MAX_ICS_LINE:
                raise FileUnreadable("line_too_long")
        else:
            lines.append(raw)
    return lines


def _split_line(line: str) -> tuple[str, dict[str, str], str] | None:
    """`NAME;PARAM=x:value` -> (NAME, params, value); colons inside quoted params are kept."""
    in_quotes = False
    for index, char in enumerate(line):
        if char == '"':
            in_quotes = not in_quotes
        elif char == ":" and not in_quotes:
            head, value = line[:index], line[index + 1 :]
            break
    else:
        return None
    name, *raw_params = head.split(";")
    params: dict[str, str] = {}
    for param in raw_params:
        key, _, val = param.partition("=")
        params[key.upper()] = val.strip('"')
    return name.upper(), params, value


def _unescape(value: str) -> str:
    return re.sub(
        r"\\(.)", lambda m: "\n" if m.group(1) in "nN" else m.group(1), value, flags=re.DOTALL
    )


_ICS_DATE = re.compile(r"^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$")


def _ics_time(
    value: str, params: dict[str, str], label: str, notes: list[NoteCode]
) -> tuple[str | None, str | None]:
    """(ISO string, IANA zone) of a DTSTART/DTEND value; floating and all-day stay naive."""
    match = _ICS_DATE.match(value.strip())
    if match is None:
        notes.append(NoteCode(code="time_not_understood", params={"field": label}))
        return None, None
    year, month, day, hour, minute, second, utc = match.groups()
    try:
        if hour is None:
            return date(int(year), int(month), int(day)).isoformat() + "T00:00:00", None
        naive = datetime(int(year), int(month), int(day), int(hour), int(minute), int(second or 0))
    except ValueError:
        notes.append(NoteCode(code="time_not_understood", params={"field": label}))
        return None, None
    if utc:
        return naive.replace(tzinfo=ZoneInfo("UTC")).isoformat(), None
    tzid = params.get("TZID")
    if tzid:
        try:
            zone = ZoneInfo(tzid)
        except ZoneInfoNotFoundError, ValueError, OSError:
            notes.append(NoteCode(code="time_zone_unknown", params={"field": label}))
            return naive.isoformat(), None
        return naive.replace(tzinfo=zone).isoformat(), tzid
    return naive.isoformat(), None


def parse_ics(data: bytes) -> list[FileBooking]:
    """One draft per VEVENT (at most `MAX_VEVENTS`), or `FileUnreadable`."""
    if len(data) > MAX_ICS_BYTES:
        raise FileUnreadable("too_large")
    lines = _unfold(data.decode("utf-8-sig", errors="replace"))
    events: list[dict[str, tuple[dict[str, str], str]]] = []
    stack: list[str] = []
    current: dict[str, tuple[dict[str, str], str]] | None = None
    saw_calendar = False
    event_count = 0
    for line in lines:
        parts = _split_line(line)
        if parts is None:
            continue
        name, params, value = parts
        if name == "BEGIN":
            kind = value.strip().upper()
            if len(stack) >= MAX_ICS_DEPTH:
                raise FileUnreadable("too_deep")
            stack.append(kind)
            saw_calendar = saw_calendar or kind == "VCALENDAR"
            if kind == "VEVENT":
                event_count += 1  # nested ones count too
                if event_count > MAX_VEVENTS:
                    raise FileUnreadable("too_many_events")
                if len(stack) == 2 and stack[0] == "VCALENDAR":
                    current = {}
                    events.append(current)
        elif name == "END":
            if stack and stack[-1] == value.strip().upper():
                stack.pop()
                if value.strip().upper() == "VEVENT":
                    current = None
        elif current is not None and stack[-1] == "VEVENT" and name not in current:
            current[name] = (params, value)
    if not saw_calendar or not events:
        raise FileUnreadable("no_events")

    drafts: list[FileBooking] = []
    for event in events:
        notes: list[NoteCode] = []
        starts = ends = zone = None
        if "DTSTART" in event:
            starts, zone = _ics_time(event["DTSTART"][1], event["DTSTART"][0], "starts_at", notes)
        if "DTEND" in event:
            ends, end_zone = _ics_time(event["DTEND"][1], event["DTEND"][0], "ends_at", notes)
            zone = zone or end_zone

        def prop(
            name: str, limit: int, event: dict[str, tuple[dict[str, str], str]] = event
        ) -> str | None:
            return _text(_unescape(event[name][1]), limit) if name in event else None

        summary = prop("SUMMARY", _TEXT)
        description = prop("DESCRIPTION", _NOTE)
        draft = BookingDraft(
            type="other",
            provider=summary,
            starts_at=starts,
            ends_at=ends,
            start_location=prop("LOCATION", _TEXT),
            details=[DetailItem(key="note", value=description)] if description else [],
        )
        booking = _finish(draft, notes, zone)
        if booking is not None:
            drafts.append(booking)
    if not drafts:
        raise FileUnreadable("no_events")
    return drafts
