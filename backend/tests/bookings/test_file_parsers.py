"""Booking drafts from .pkpass and .ics files: valid files, gaps, broken and hostile input."""

import io
import json
import struct
import zipfile
from pathlib import Path
from typing import Any

import pytest

from rumbo.bookings import file_parsers
from rumbo.bookings.file_parsers import (
    FileUnreadable,
    is_pkpass,
    parse_ics,
    parse_pkpass,
)
from tests.helpers.bookings import build_pkpass, build_zip, lie_about_size

FIXTURES = Path(__file__).parent / "fixtures"


def fixture(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def dump(drafts: list[Any]) -> list[dict[str, Any]]:
    return [d.model_dump(exclude={"start_place_id", "end_place_id", "trip_id"}) for d in drafts]


def test_boarding_pass_becomes_a_flight_draft() -> None:
    assert dump(parse_pkpass(fixture("boarding.pkpass"))) == [
        {
            "type": "flight",
            "provider": "Lufthansa",
            "confirmation_code": "ABC123",
            "starts_at": "2026-07-01T09:15:00+02:00",
            "ends_at": "2026-07-01T17:30:00-04:00",
            "start_location": "FRA",
            "end_location": "JFK",
            "price_minor": None,
            "currency": None,
            "details": {"flight_number": "LH400", "seat": "23A", "gate": "A13"},
            "notes": [],
            "note_codes": [],
            "timezone": None,
        }
    ]


def test_train_pass_becomes_a_train_draft_with_barcode_reference() -> None:
    assert dump(parse_pkpass(fixture("train.pkpass"))) == [
        {
            "type": "train",
            "provider": "Deutsche Bahn",
            "confirmation_code": "XYZ789",
            "starts_at": "2026-08-03T08:00:00+02:00",
            "ends_at": "2026-08-03T12:30:00+02:00",
            "start_location": "Berlin Hbf",
            "end_location": "Munich Hbf",
            "price_minor": None,
            "currency": None,
            "details": {
                "train_number": "ICE 1001",
                "carriage": "12",
                "seat": "45",
                "platform": "7",
            },
            "notes": [],
            "note_codes": [],
            "timezone": None,
        }
    ]


def test_event_ticket_becomes_an_activity_draft() -> None:
    assert dump(parse_pkpass(fixture("event.pkpass"))) == [
        {
            "type": "activity",
            "provider": "Tate Modern",
            "confirmation_code": None,
            "starts_at": "2026-09-10T14:00:00+01:00",
            "ends_at": None,
            "start_location": None,
            "end_location": None,
            "price_minor": None,
            "currency": None,
            "details": {},
            "notes": [],
            "note_codes": [],
            "timezone": None,
        }
    ]


def test_ics_with_two_events_keeps_zone_and_utc() -> None:
    first, second = parse_ics(fixture("two_events.ics"))
    assert dump([first]) == [
        {
            "type": "other",
            "provider": "Night train to Lisbon",
            "confirmation_code": None,
            "starts_at": "2026-10-05T22:10:00+02:00",
            "ends_at": "2026-10-06T07:05:00+02:00",
            "start_location": "Madrid Chamartin, Platform 3",
            "end_location": None,
            "price_minor": None,
            "currency": None,
            "details": {"note": "Seat 12 Coach 4"},
            "notes": [],
            "note_codes": [],
            "timezone": "Europe/Madrid",
        }
    ]
    # the VALARM text is not the event description
    assert dump([second]) == [
        {
            "type": "other",
            "provider": "Museum visit",
            "confirmation_code": None,
            "starts_at": "2026-11-01T12:00:00+00:00",
            "ends_at": None,
            "start_location": None,
            "end_location": None,
            "price_minor": None,
            "currency": None,
            "details": {},
            "notes": [],
            "note_codes": [],
            "timezone": None,
        }
    ]


def test_ics_floating_and_all_day_stay_naive() -> None:
    ics = (
        b"BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20261101T120000\nSUMMARY:A\nEND:VEVENT\n"
        b"BEGIN:VEVENT\nDTSTART;VALUE=DATE:20261102\nDTEND;VALUE=DATE:20261103\nSUMMARY:B\n"
        b"END:VEVENT\nEND:VCALENDAR\n"
    )
    floating, all_day = parse_ics(ics)
    # kept naive: the import pipeline reads them in the resolved place's zone
    assert floating.starts_at == "2026-11-01T12:00:00"
    assert all_day.starts_at == "2026-11-02T00:00:00"
    assert all_day.ends_at == "2026-11-03T00:00:00"
    assert floating.note_codes == [] and all_day.note_codes == []


def test_ics_unknown_zone_name_is_not_kept() -> None:
    ics = (
        b"BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;TZID=W. Europe Standard Time:20261101T120000\n"
        b"SUMMARY:A\nEND:VEVENT\nEND:VCALENDAR\n"
    )
    [draft] = parse_ics(ics)
    assert draft.timezone is None
    assert [(n.code, n.params) for n in draft.note_codes] == [
        ("time_zone_unknown", {"field": "starts_at"})
    ]


@pytest.mark.parametrize("tzid", ["../../etc/passwd", "Mars/Base", "/etc/passwd", "A" * 300])
def test_ics_hostile_or_unknown_tzid_gives_the_unknown_zone_code(tzid: str) -> None:
    ics = (
        f"BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;TZID={tzid}:20261101T120000\nSUMMARY:A\n"
        "END:VEVENT\nEND:VCALENDAR\n"
    ).encode()
    [draft] = parse_ics(ics)
    assert draft.timezone is None
    assert draft.starts_at == "2026-11-01T12:00:00"
    assert [n.code for n in draft.note_codes] == ["time_zone_unknown"]


def test_pass_without_dates_locations_or_signature_still_parses() -> None:
    data = build_pkpass(
        {"organizationName": "Flix", "boardingPass": {"transitType": "PKTransitTypeBus"}}
    )
    [draft] = parse_pkpass(data)
    assert (draft.type, draft.provider) == ("bus", "Flix")
    assert draft.starts_at is None and draft.ends_at is None
    assert draft.start_location is None and draft.end_location is None
    assert draft.confirmation_code is None


def test_ics_without_end_or_location_yields_null_fields() -> None:
    ics = b"BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:Walk\nEND:VEVENT\nEND:VCALENDAR\n"
    [draft] = parse_ics(ics)
    assert draft.starts_at is None and draft.ends_at is None and draft.start_location is None


def test_flight_without_number_is_saved_as_other() -> None:
    data = build_pkpass(
        {
            "organizationName": "Air X",
            "description": "Pass",
            "boardingPass": {"transitType": "PKTransitTypeAir"},
        }
    )
    [draft] = parse_pkpass(data)
    assert draft.type == "other"
    assert draft.details == {"note": "Pass"}
    assert [n.code for n in draft.note_codes] == ["details_incomplete"]


@pytest.mark.parametrize(
    ("transit", "expected"),
    [("PKTransitTypeBoat", "ferry"), ("PKTransitTypeGeneric", "other"), ("nonsense", "other")],
)
def test_transit_types_map_to_booking_types(transit: str, expected: str) -> None:
    [draft] = parse_pkpass(build_pkpass({"boardingPass": {"transitType": transit}}))
    assert draft.type == expected


def test_long_barcode_message_is_not_used_as_reference() -> None:
    data = build_pkpass({"barcode": {"message": "X" * 300}, "generic": {}})
    assert parse_pkpass(data)[0].confirmation_code is None


def test_control_characters_are_stripped_from_text() -> None:
    data = build_pkpass({"organizationName": "Evil\x00\x07 <b>Air</b>‮", "generic": {}})
    assert parse_pkpass(data)[0].provider == "Evil <b>Air</b>"


# --- unreadable files -----------------------------------------------------------------------


@pytest.mark.parametrize(
    "data",
    [
        b"not a zip",
        b"",
        build_zip({"icon.png": b"x"}),
        build_zip({"sub/pass.json": b"{}"}),
        build_zip({"pass.json": b"{not json"}),
        build_zip({"pass.json": b"[1, 2]"}),
        build_zip({"pass.json": b"\xff\xfe\x00"}),
    ],
)
def test_unreadable_pass_raises(data: bytes) -> None:
    with pytest.raises(FileUnreadable):
        parse_pkpass(data)
    assert not is_pkpass(data)


@pytest.mark.parametrize(
    "data",
    [
        b"",
        b"hello",
        b"BEGIN:VCALENDAR\nEND:VCALENDAR\n",
        b"BEGIN:VEVENT\nSUMMARY:x\nEND:VEVENT\n",  # no calendar wrapper
    ],
)
def test_unreadable_ics_raises(data: bytes) -> None:
    with pytest.raises(FileUnreadable):
        parse_ics(data)


def test_is_pkpass_accepts_a_real_pass_only() -> None:
    assert is_pkpass(fixture("boarding.pkpass"))
    assert not is_pkpass(build_zip({"a.txt": b"x"}))
    assert not is_pkpass(b"BEGIN:VCALENDAR")


# --- hostile input --------------------------------------------------------------------------


def test_zip_bomb_is_rejected_at_the_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    bomb = build_pkpass(b" " * (200 * 1024 * 1024))
    assert len(bomb) < 1024 * 1024
    reads: list[int] = []
    real = zipfile.ZipExtFile.read

    def spy(self: zipfile.ZipExtFile, n: int = -1) -> bytes:
        chunk = real(self, n)
        reads.append(len(chunk))
        return chunk

    monkeypatch.setattr(zipfile.ZipExtFile, "read", spy)
    with pytest.raises(FileUnreadable):
        parse_pkpass(bomb)
    assert max(reads) <= file_parsers.MAX_PASS_JSON_BYTES + 1
    assert not is_pkpass(bomb)


def _bounded_reads(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    reads: list[int] = []
    real = zipfile.ZipExtFile.read

    def spy(self: zipfile.ZipExtFile, n: int = -1) -> bytes:
        chunk = real(self, n)
        reads.append(len(chunk))
        return chunk

    monkeypatch.setattr(zipfile.ZipExtFile, "read", spy)
    return reads


def test_declared_size_lie_does_not_widen_the_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    # valid JSON prefix, then padding far over the cap; the header claims 10 bytes
    body = b'{"organizationName": "A", "generic": {}}' + b" " * (50 * 1024 * 1024)
    lied = lie_about_size(build_pkpass(body), "pass.json", 10)
    reads = _bounded_reads(monkeypatch)
    try:
        parse_pkpass(lied)
    except FileUnreadable:
        pass
    assert max(reads, default=0) <= file_parsers.MAX_PASS_JSON_BYTES + 1


def test_declared_size_too_large_lie_is_rejected_at_the_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    lied = lie_about_size(build_pkpass(b" " * (50 * 1024 * 1024)), "pass.json", 1 << 30)
    reads = _bounded_reads(monkeypatch)
    with pytest.raises(FileUnreadable):
        parse_pkpass(lied)
    assert max(reads) <= file_parsers.MAX_PASS_JSON_BYTES + 1


def test_compress_size_lie_never_widens_what_is_read() -> None:
    # a compressed-size lie fails in zipfile (overlapping entries), a clean reason, no ratio check
    body = json.dumps({"organizationName": "A", "pad": " " * (200 * 1024)}).encode()
    lied = lie_about_size(build_pkpass(body), "pass.json", 10_000_000, field="compress")
    with pytest.raises(FileUnreadable) as caught:
        parse_pkpass(lied)
    assert caught.value.reason == "bad_archive"


def test_deeply_nested_pass_json_is_unreadable() -> None:
    with pytest.raises(FileUnreadable):
        parse_pkpass(build_pkpass(b"[" * 200_000))
    with pytest.raises(FileUnreadable):
        parse_pkpass(build_pkpass(b'{"a":' * 50_000))


@pytest.mark.parametrize("wrong", [{"a": 1}, 5, "text", [1, "x", None], True])
@pytest.mark.parametrize(
    "field",
    ["barcodes", "barcode", "boardingPass", "eventTicket", "organizationName", "relevantDate"],
)
def test_wrong_typed_pass_fields_never_crash(field: str, wrong: Any) -> None:
    try:
        parse_pkpass(build_pkpass({field: wrong, "generic": {}}))
    except FileUnreadable:
        pass


@pytest.mark.parametrize("wrong", [{"a": 1}, 5, "text", [1, "x"], None])
@pytest.mark.parametrize("group", ["headerFields", "primaryFields", "backFields"])
def test_wrong_typed_field_lists_never_crash(group: str, wrong: Any) -> None:
    pass_json = {"boardingPass": {"transitType": ["x"], group: wrong, "auxiliaryFields": [wrong]}}
    try:
        parse_pkpass(build_pkpass(pass_json))
    except FileUnreadable:
        pass


def test_highly_compressible_pass_json_under_the_cap_is_read() -> None:
    body = json.dumps({"organizationName": "A", "pad": " " * (200 * 1024), "generic": {}}).encode()
    assert len(body) < file_parsers.MAX_PASS_JSON_BYTES
    assert parse_pkpass(build_pkpass(body))[0].provider == "A"


def test_too_many_entries_are_rejected() -> None:
    entries = {f"f{i}.txt": b"x" for i in range(file_parsers.MAX_ZIP_ENTRIES + 1)}
    entries["pass.json"] = b"{}"
    with pytest.raises(FileUnreadable) as caught:
        parse_pkpass(build_zip(entries))
    assert caught.value.reason == "too_many_entries"


def test_central_directory_larger_than_the_count_claims_is_rejected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entries = {f"f{i}.txt": b"x" for i in range(3000)}
    entries["pass.json"] = b"{}"
    data = bytearray(build_zip(entries, compress=False))
    at = data.rfind(b"PK\x05\x06")
    struct.pack_into("<HH", data, at + 8, 1, 1)  # entry counts lie low, directory size stays
    built: list[int] = []
    real = zipfile.ZipInfo.__init__

    def spy(self: zipfile.ZipInfo, *args: Any, **kwargs: Any) -> None:
        built.append(1)
        real(self, *args, **kwargs)

    monkeypatch.setattr(zipfile.ZipInfo, "__init__", spy)
    with pytest.raises(FileUnreadable) as caught:
        parse_pkpass(bytes(data))
    assert caught.value.reason == "too_many_entries"
    assert built == []  # rejected before zipfile built any entry


@pytest.mark.parametrize("data", [b"PK\x03\x04" + b"\0" * 100, b"PK\x05\x06" + b"\0" * 5])
def test_archive_without_a_complete_end_record_is_bad(data: bytes) -> None:
    with pytest.raises(FileUnreadable) as caught:
        parse_pkpass(data)
    assert caught.value.reason == "bad_archive"


def test_oversized_pass_json_is_rejected() -> None:
    import os

    body = json.dumps({"x": os.urandom(file_parsers.MAX_PASS_JSON_BYTES).hex()}).encode()
    with pytest.raises(FileUnreadable):
        parse_pkpass(build_pkpass(body))


def test_oversized_archive_is_rejected() -> None:
    with pytest.raises(FileUnreadable):
        parse_pkpass(b"x" * (file_parsers.MAX_PKPASS_BYTES + 1))


def test_hostile_entry_names_are_never_written_or_resolved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    evil = {"../../evil": b"x", "/abs/evil": b"x", "../pass.json": b'{"organizationName": "Evil"}'}
    data = build_zip({**evil, "pass.json": b'{"organizationName": "Good", "generic": {}}'})
    assert parse_pkpass(data)[0].provider == "Good"
    with pytest.raises(FileUnreadable):  # only a root pass.json counts, never a traversal name
        parse_pkpass(build_zip(evil))
    assert list(tmp_path.iterdir()) == []
    assert not Path("/abs/evil").exists()
    assert not (tmp_path.parent / "evil").exists()
    zipfile.ZipFile(io.BytesIO(data)).close()


def test_too_many_events_are_rejected() -> None:
    event = b"BEGIN:VEVENT\nSUMMARY:x\nEND:VEVENT\n"
    ics = b"BEGIN:VCALENDAR\n" + event * (file_parsers.MAX_VEVENTS + 1) + b"END:VCALENDAR\n"
    with pytest.raises(FileUnreadable):
        parse_ics(ics)
    ok = b"BEGIN:VCALENDAR\n" + event * file_parsers.MAX_VEVENTS + b"END:VCALENDAR\n"
    assert len(parse_ics(ok)) == file_parsers.MAX_VEVENTS


def test_deeply_nested_ics_is_rejected_fast() -> None:
    ics = b"BEGIN:VCALENDAR\n" + b"BEGIN:X\n" * 50_000
    with pytest.raises(FileUnreadable):
        parse_ics(ics)


def test_nested_vevents_count_toward_the_cap() -> None:
    ics = b"BEGIN:VCALENDAR\nBEGIN:VEVENT\n" + b"BEGIN:VEVENT\nEND:VEVENT\n" * 30
    ics += b"END:VEVENT\nEND:VCALENDAR\n"
    with pytest.raises(FileUnreadable):
        parse_ics(ics)


def test_vevent_outside_the_calendar_root_is_not_a_booking() -> None:
    ics = b"BEGIN:VCALENDAR\nBEGIN:VFREEBUSY\nBEGIN:VEVENT\nSUMMARY:x\nEND:VEVENT\nEND:VFREEBUSY\n"
    with pytest.raises(FileUnreadable):
        parse_ics(ics + b"END:VCALENDAR\n")


def test_oversized_ics_is_rejected() -> None:
    with pytest.raises(FileUnreadable):
        parse_ics(b"BEGIN:VCALENDAR\n" + b"X" * (file_parsers.MAX_ICS_BYTES + 1))


def test_endless_folded_line_is_rejected() -> None:
    ics = b"BEGIN:VCALENDAR\nBEGIN:VEVENT\nDESCRIPTION:a\n" + b" bbbbbbbb\n" * 2000
    with pytest.raises(FileUnreadable):
        parse_ics(ics)


def test_ics_text_is_capped_and_plain() -> None:
    ics = (
        b"BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:" + b"s" * 5000 + b"\nLOCATION:l\x07oc\n"
        b"DESCRIPTION:" + b"d" * 5000 + b"\nEND:VEVENT\nEND:VCALENDAR\n"
    )
    [draft] = parse_ics(ics)
    assert draft.provider is not None and len(draft.provider) == 200
    assert draft.start_location == "l oc"
    assert len(str(draft.details["note"])) == 1000


def test_parsers_make_no_llm_call() -> None:
    source = Path(file_parsers.__file__).read_text()
    assert "integrations" not in source and "ai_settings" not in source


# --- review round 1: zip64, compression methods, encryption, long ics lines ------------------


def _spy_entries(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    built: list[int] = []
    real = zipfile.ZipInfo.__init__

    def spy(self: zipfile.ZipInfo, *args: Any, **kwargs: Any) -> None:
        built.append(1)
        real(self, *args, **kwargs)

    monkeypatch.setattr(zipfile.ZipInfo, "__init__", spy)
    return built


def test_zip64_archive_is_rejected_before_zipfile_parses_the_directory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entries = {f"f{i}.txt": b"x" for i in range(3000)}
    entries["pass.json"] = b"{}"
    data = bytearray(build_zip(entries, compress=False))
    at = data.rfind(b"PK\x05\x06")
    directory_size, directory_offset = struct.unpack_from("<LL", data, at + 12)
    struct.pack_into("<HH", data, at + 8, 1, 1)  # the plain record claims one entry
    struct.pack_into("<L", data, at + 12, 100)  # and a small directory
    zip64 = struct.pack(
        "<4sQ2H2L4Q",
        b"PK\x06\x06",
        44,
        45,
        45,
        0,
        0,
        len(entries),
        len(entries),
        directory_size,
        directory_offset,
    )
    locator = struct.pack("<4sLQL", b"PK\x06\x07", 0, at, 1)
    forged = bytes(data[:at]) + zip64 + locator + bytes(data[at:])
    built = _spy_entries(monkeypatch)
    with pytest.raises(FileUnreadable):
        parse_pkpass(forged)
    assert built == []
    assert not is_pkpass(forged)


def _set_flag_bits(archive: bytes, bits: int) -> bytes:
    data = bytearray(archive)
    for signature, offset in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
        start = 0
        while (at := data.find(signature, start)) != -1:
            (flags,) = struct.unpack_from("<H", data, at + offset)
            struct.pack_into("<H", data, at + offset, flags | bits)
            start = at + 4
    return bytes(data)


@pytest.mark.parametrize("method", [zipfile.ZIP_LZMA, zipfile.ZIP_BZIP2])
def test_pass_json_with_an_exotic_compression_method_is_rejected(method: int) -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(
            zipfile.ZipInfo("pass.json"), b'{"organizationName": "A", "generic": {}}', method
        )
    with pytest.raises(FileUnreadable):
        parse_pkpass(buffer.getvalue())


def test_encrypted_pass_json_is_rejected() -> None:
    data = _set_flag_bits(build_pkpass({"organizationName": "A", "generic": {}}), 0x1)
    with pytest.raises(FileUnreadable):
        parse_pkpass(data)


def test_single_long_unfolded_ics_line_is_rejected() -> None:
    ics = (
        b"BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:"
        + b"s" * 300_000
        + b"\nEND:VEVENT\nEND:VCALENDAR\n"
    )
    with pytest.raises(FileUnreadable) as caught:
        parse_ics(ics)
    assert caught.value.reason == "line_too_long"


def test_text_is_truncated_before_the_control_character_regex(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[int] = []
    real = file_parsers._CONTROL

    class Spy:
        def sub(self, repl: str, text: str) -> str:
            seen.append(len(text))
            return real.sub(repl, text)

    monkeypatch.setattr(file_parsers, "_CONTROL", Spy())
    file_parsers._text("x" * 1_000_000, 200)
    assert max(seen) <= 200 * 4
