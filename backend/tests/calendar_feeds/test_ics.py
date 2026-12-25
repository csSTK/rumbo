import re
import uuid
from datetime import UTC, date, datetime

import pytest

from rumbo.calendar_feeds.ics import (
    CalBooking,
    CalDay,
    CalendarContent,
    CalLodging,
    CalTrip,
    build_ics,
    escape_text,
    fold_line,
)

STAMP = datetime(2026, 5, 1, 12, 30, 15, tzinfo=UTC)


def _unfold(ics: str) -> list[str]:
    assert ics.endswith("\r\n")
    return ics.removesuffix("\r\n").replace("\r\n ", "").split("\r\n")


def _booking(**kw: object) -> CalBooking:
    values: dict[str, object] = {
        "id": uuid.uuid4(),
        "type": "train",
        "provider": None,
        "starts_at": datetime(2026, 7, 10, 8, 0, tzinfo=UTC),
        "ends_at": datetime(2026, 7, 10, 10, 0, tzinfo=UTC),
        "location": None,
        "start_zone": None,
        "end_zone": None,
        "updated_at": STAMP,
    }
    return CalBooking(**(values | kw))  # type: ignore[arg-type]


def _content(bookings: list[CalBooking] | None = None, **kw: object) -> CalendarContent:
    trip = kw.pop("trip", CalTrip(title="Portugal", start_date=None))
    return CalendarContent(trip=trip, bookings=bookings or [], **kw)  # type: ignore[arg-type]


def _day(position: int, **kw: object) -> CalDay:
    values: dict[str, object] = {
        "id": uuid.uuid4(),
        "position": position,
        "title": None,
        "stay_place_name": None,
        "stop_names": [],
        "updated_at": STAMP,
    }
    return CalDay(**(values | kw))  # type: ignore[arg-type]


def test_empty_trip_is_a_valid_calendar_without_events() -> None:
    lines = _unfold(build_ics(_content()))
    assert lines[0] == "BEGIN:VCALENDAR" and lines[-1] == "END:VCALENDAR"
    assert "VERSION:2.0" in lines
    assert not any(line.startswith("BEGIN:VEVENT") for line in lines)


def test_has_calendar_name_prodid_and_refresh_hints() -> None:
    lines = _unfold(build_ics(_content()))
    assert "X-WR-CALNAME:Portugal" in lines
    assert any(line.startswith("PRODID:") for line in lines)
    assert "REFRESH-INTERVAL;VALUE=DURATION:PT1H" in lines
    assert "X-PUBLISHED-TTL:PT1H" in lines


def test_uses_crlf_line_endings_only() -> None:
    ics = build_ics(_content([_booking()]))
    assert "\n" not in ics.replace("\r\n", "")
    assert "\r" not in ics.replace("\r\n", "")


def test_europe_summer_and_winter_times_use_tzid_with_one_vtimezone() -> None:
    summer = _booking(
        starts_at=datetime(2026, 7, 10, 8, 0, tzinfo=UTC),
        ends_at=datetime(2026, 7, 10, 10, 0, tzinfo=UTC),
        start_zone="Europe/Berlin",
    )
    winter = _booking(
        starts_at=datetime(2026, 12, 10, 8, 0, tzinfo=UTC),
        ends_at=datetime(2026, 12, 10, 10, 0, tzinfo=UTC),
        start_zone="Europe/Berlin",
    )
    lines = _unfold(build_ics(_content([summer, winter])))
    assert "DTSTART;TZID=Europe/Berlin:20260710T100000" in lines
    assert "DTEND;TZID=Europe/Berlin:20260710T120000" in lines
    assert "DTSTART;TZID=Europe/Berlin:20261210T090000" in lines
    assert lines.count("TZID:Europe/Berlin") == 1
    assert lines.count("BEGIN:VTIMEZONE") == 1
    assert "BEGIN:DAYLIGHT" in lines and "BEGIN:STANDARD" in lines
    # Spring forward (March 29, 2026, 02:00 CET) and back (October 25, 03:00 CEST).
    assert "DTSTART:20260329T020000" in lines
    assert "DTSTART:20261025T030000" in lines
    assert "TZOFFSETFROM:+0100" in lines and "TZOFFSETTO:+0200" in lines


def test_zone_without_dst_gets_standard_only() -> None:
    b = _booking(start_zone="Asia/Tokyo")
    lines = _unfold(build_ics(_content([b])))
    assert "DTSTART;TZID=Asia/Tokyo:20260710T170000" in lines
    assert "BEGIN:STANDARD" in lines
    assert "BEGIN:DAYLIGHT" not in lines
    assert lines.count("BEGIN:STANDARD") == 1
    assert "TZOFFSETFROM:+0900" in lines and "TZOFFSETTO:+0900" in lines


def test_flight_with_different_start_and_end_zones() -> None:
    b = _booking(
        type="flight",
        starts_at=datetime(2026, 7, 10, 8, 0, tzinfo=UTC),
        ends_at=datetime(2026, 7, 10, 20, 0, tzinfo=UTC),
        start_zone="Europe/Berlin",
        end_zone="Asia/Tokyo",
    )
    lines = _unfold(build_ics(_content([b])))
    assert "DTSTART;TZID=Europe/Berlin:20260710T100000" in lines
    assert "DTEND;TZID=Asia/Tokyo:20260711T050000" in lines
    assert "TZID:Europe/Berlin" in lines and "TZID:Asia/Tokyo" in lines
    assert lines.count("BEGIN:VTIMEZONE") == 2


def test_place_without_zone_falls_back_to_utc() -> None:
    lines = _unfold(build_ics(_content([_booking()])))
    assert "DTSTART:20260710T080000Z" in lines
    assert "DTEND:20260710T100000Z" in lines
    assert "BEGIN:VTIMEZONE" not in lines


def test_unknown_zone_name_falls_back_to_utc() -> None:
    lines = _unfold(build_ics(_content([_booking(start_zone="Mars/Olympus")])))
    assert "DTSTART:20260710T080000Z" in lines
    assert "BEGIN:VTIMEZONE" not in lines


def test_booking_without_end_lasts_one_hour() -> None:
    lines = _unfold(build_ics(_content([_booking(ends_at=None)])))
    assert "DTEND:20260710T090000Z" in lines


def test_crlf_in_booking_title_cannot_inject_a_property() -> None:
    evil = "x\r\nATTENDEE:mailto:evil@example.com\rBEGIN:VEVENT\nSUMMARY:hijack"
    b = _booking(provider=evil, location="a\r\nURL:http://evil")
    ics = build_ics(_content([b]))
    lines = _unfold(ics)
    assert not any(line.startswith(("ATTENDEE", "URL", "SUMMARY:hijack")) for line in lines)
    assert lines.count("BEGIN:VEVENT") == 1
    summary = next(line for line in lines if line.startswith("SUMMARY:"))
    assert (
        summary
        == "SUMMARY:Train: x\\nATTENDEE:mailto:evil@example.com\\nBEGIN:VEVENT\\nSUMMARY:hijack"
    )


def test_escapes_backslash_semicolon_comma_and_all_line_breaks() -> None:
    assert escape_text("a\\b;c,d\r\ne\rf\ng") == "a\\\\b\\;c\\,d\\ne\\nf\\ng"


def test_drops_other_control_characters() -> None:
    assert escape_text("a\x00b\x1bc\x7fd") == "abcd"


def test_long_line_with_umlauts_folds_at_75_octets_with_valid_utf8() -> None:
    provider = "Überlandbus Müller-Lüdenscheidt für Österreich " * 6
    ics = build_ics(_content([_booking(provider=provider, location="Köln, Straße der Zähne")]))
    for physical in ics.removesuffix("\r\n").split("\r\n"):
        assert len(physical.encode("utf-8")) <= 75
        physical.encode("utf-8").decode("utf-8")
    summary = next(line for line in _unfold(ics) if line.startswith("SUMMARY:"))
    assert summary == "SUMMARY:Train: " + provider.replace(",", "\\,")
    assert "\r\n " in ics


def test_fold_line_keeps_short_lines_intact_and_never_splits_a_character() -> None:
    assert fold_line("A" * 75) == "A" * 75
    folded = fold_line("ä" * 100).split("\r\n")
    assert all(len(p.encode()) <= 75 for p in folded)
    assert "".join(p.removeprefix(" ") if i else p for i, p in enumerate(folded)) == "ä" * 100


def test_day_events_need_a_trip_start_date() -> None:
    no_start = _content(days=[_day(0, title="Lisbon")])
    assert "BEGIN:VEVENT" not in build_ics(no_start)


def test_day_events_use_title_stay_or_first_stop_and_list_stops() -> None:
    days = [
        _day(0, title="  Arrival ", stop_names=["Alfama", "Baixa"]),
        _day(1, stay_place_name="Porto", stop_names=["Ribeira"]),
        _day(2, stop_names=["Douro"]),
        _day(3),
    ]
    c = _content(days=days, trip=CalTrip(title="Portugal", start_date=date(2026, 9, 30)))
    lines = _unfold(build_ics(c))
    assert "SUMMARY:Day 1: Arrival" in lines
    assert "SUMMARY:Day 2: Porto" in lines
    assert "SUMMARY:Day 3: Douro" in lines
    assert "SUMMARY:Day 4" in lines
    assert "DTSTART;VALUE=DATE:20260930" in lines
    assert "DTEND;VALUE=DATE:20261001" in lines
    assert "DTSTART;VALUE=DATE:20261003" in lines
    assert "DESCRIPTION:Alfama\\nBaixa" in lines


def test_start_and_back_lines_of_the_origin_in_description() -> None:
    days = [_day(0, stop_names=["Alfama"]), _day(1), _day(2, stop_names=["Sintra"])]
    trip = CalTrip(title="T", start_date=date(2026, 9, 1), origin_name="Berlin")
    lines = _unfold(build_ics(_content(days=days, trip=trip)))
    assert "DESCRIPTION:Start: Berlin\\nAlfama" in lines
    assert "DESCRIPTION:Sintra\\nBack: Berlin" in lines
    assert sum(line.startswith("DESCRIPTION:") for line in lines) == 2


def test_single_day_gets_start_and_back_in_one_description() -> None:
    trip = CalTrip(title="T", start_date=date(2026, 9, 1), origin_name="Berlin")
    lines = _unfold(build_ics(_content(days=[_day(0, stop_names=["A"])], trip=trip)))
    assert "DESCRIPTION:Start: Berlin\\nA\\nBack: Berlin" in lines


def test_german_labels_for_days_origin_lodging_and_bookings() -> None:
    d = _day(0, title="Ankunft")
    lodging = CalLodging(id=uuid.uuid4(), place_name="Hotel Sol", day_ids=[d.id], updated_at=STAMP)
    trip = CalTrip(title="Reise", start_date=date(2026, 9, 1), origin_name="Berlin")
    c = CalendarContent(
        trip=trip,
        locale="de",
        days=[d],
        lodgings=[lodging],
        bookings=[_booking(type="flight", provider="TAP")],
    )
    lines = _unfold(build_ics(c))
    assert "SUMMARY:Tag 1: Ankunft" in lines
    assert "DESCRIPTION:Start: Berlin\\nZurück: Berlin" in lines
    assert "SUMMARY:Unterkunft: Hotel Sol" in lines
    assert "SUMMARY:Flug: TAP" in lines


def test_english_labels_and_unknown_locale() -> None:
    d = _day(0, title="Arrival")
    lodging = CalLodging(id=uuid.uuid4(), place_name="Hotel Sol", day_ids=[d.id], updated_at=STAMP)
    trip = CalTrip(title="Trip", start_date=date(2026, 9, 1))
    c = CalendarContent(trip=trip, locale="it", days=[d], lodgings=[lodging])
    lines = _unfold(build_ics(c))
    assert "SUMMARY:Day 1: Arrival" in lines
    assert "SUMMARY:Stay: Hotel Sol" in lines


def test_spanish_and_french_labels() -> None:
    d = _day(0, title="Llegada")
    lodging = CalLodging(id=uuid.uuid4(), place_name="Hotel Sol", day_ids=[d.id], updated_at=STAMP)
    trip = CalTrip(title="Trip", start_date=date(2026, 9, 1))
    es = _unfold(build_ics(CalendarContent(trip=trip, locale="es", days=[d], lodgings=[lodging])))
    fr = _unfold(build_ics(CalendarContent(trip=trip, locale="fr", days=[d], lodgings=[lodging])))
    assert "SUMMARY:Día 1: Llegada" in es
    assert "SUMMARY:Estancia: Hotel Sol" in es
    assert "SUMMARY:Jour 1\u00a0: Llegada" in fr
    assert "SUMMARY:Séjour\u00a0: Hotel Sol" in fr


def test_lodging_spans_from_first_night_to_day_after_last() -> None:
    days = [_day(0), _day(1), _day(2), _day(3)]
    lodging = CalLodging(
        id=uuid.uuid4(),
        place_name="Hotel Sol",
        day_ids=[days[1].id, days[2].id],
        updated_at=STAMP,
    )
    trip = CalTrip(title="T", start_date=date(2026, 9, 1))
    lines = _unfold(build_ics(_content(days=days, lodgings=[lodging], trip=trip)))
    assert "DTSTART;VALUE=DATE:20260902" in lines
    assert "DTEND;VALUE=DATE:20260904" in lines
    assert "LOCATION:Hotel Sol" in lines


def test_booking_location_summary_and_uid() -> None:
    b = _booking(provider="Camper, Inc.", type="car_rental", location="Airport; Gate 1")
    lines = _unfold(build_ics(_content([b])))
    assert f"UID:{b.id}@rumbo" in lines
    assert "SUMMARY:Car rental: Camper\\, Inc." in lines
    assert "LOCATION:Airport\\; Gate 1" in lines


def test_lodging_location_is_the_place_address_when_it_has_one() -> None:
    d = _day(0, title="Arrival")
    lodging = CalLodging(
        id=uuid.uuid4(),
        place_name="Hotel Sol",
        place_address="Calle Mayor 1, Madrid",
        day_ids=[d.id],
        updated_at=STAMP,
    )
    trip = CalTrip(title="Trip", start_date=date(2026, 9, 1))
    lines = _unfold(build_ics(CalendarContent(trip=trip, days=[d], lodgings=[lodging])))
    assert "LOCATION:Calle Mayor 1\\, Madrid" in lines
    assert "LOCATION:Hotel Sol" not in lines
    assert "SUMMARY:Stay: Hotel Sol" in lines


def test_lodging_without_a_place_name_uses_the_translated_fallback() -> None:
    d = _day(0, title="Arrival")
    trip = CalTrip(title="Trip", start_date=date(2026, 9, 1))
    expected = {
        "en": "SUMMARY:Stay: Lodging",
        "de": "SUMMARY:Unterkunft: Unterkunft",
        "es": "SUMMARY:Estancia: Alojamiento",
        "fr": "SUMMARY:Séjour\u00a0: Hébergement",
    }
    for locale, summary in expected.items():
        lodging = CalLodging(id=uuid.uuid4(), place_name="  ", day_ids=[d.id], updated_at=STAMP)
        lines = _unfold(
            build_ics(CalendarContent(trip=trip, locale=locale, days=[d], lodgings=[lodging]))
        )
        assert summary in lines, locale
        assert not any(line.startswith("LOCATION:") for line in lines), locale


def test_lodging_uid_and_dtstamp_stay_when_only_the_address_changes() -> None:
    d = _day(0)
    trip = CalTrip(title="Trip", start_date=date(2026, 9, 1))
    before = CalLodging(id=uuid.uuid4(), place_name="Hotel Sol", day_ids=[d.id], updated_at=STAMP)
    after = CalLodging(
        id=before.id,
        place_name="Hotel Sol",
        place_address="Calle Mayor 1",
        day_ids=[d.id],
        updated_at=STAMP,
    )
    first = _unfold(build_ics(CalendarContent(trip=trip, days=[d], lodgings=[before])))
    second = _unfold(build_ics(CalendarContent(trip=trip, days=[d], lodgings=[after])))
    for lines in (first, second):
        assert f"UID:{before.id}@rumbo" in lines
        assert "DTSTAMP:20260501T123015Z" in lines


def test_day_and_lodging_uids_are_their_ids() -> None:
    d = _day(0)
    lodging = CalLodging(id=uuid.uuid4(), place_name="H", day_ids=[d.id], updated_at=STAMP)
    trip = CalTrip(title="T", start_date=date(2026, 9, 1))
    lines = _unfold(build_ics(_content(days=[d], lodgings=[lodging], trip=trip)))
    assert f"UID:{d.id}@rumbo" in lines and f"UID:{lodging.id}@rumbo" in lines


def test_dtstamp_and_last_modified_come_from_updated_at() -> None:
    lines = _unfold(build_ics(_content([_booking()])))
    assert "DTSTAMP:20260501T123015Z" in lines
    assert "LAST-MODIFIED:20260501T123015Z" in lines


def test_never_writes_a_confirmation_line() -> None:
    assert "DESCRIPTION" not in build_ics(_content([_booking()]))


def test_identical_input_gives_identical_bytes_regardless_of_input_order() -> None:
    bookings = [
        _booking(start_zone="Europe/Berlin"),
        _booking(start_zone="Asia/Tokyo", starts_at=datetime(2026, 1, 3, tzinfo=UTC)),
        _booking(type="bus", starts_at=datetime(2026, 7, 10, 8, 0, tzinfo=UTC)),
    ]
    days = [_day(1), _day(0, title="a")]
    trip = CalTrip(title="T", start_date=date(2026, 9, 1), origin_name="Home")
    first = build_ics(_content(bookings, days=days, trip=trip))
    second = build_ics(_content(list(reversed(bookings)), days=list(reversed(days)), trip=trip))
    assert first == build_ics(_content(bookings, days=days, trip=trip))
    assert first == second
    assert first.encode() == second.encode()


def test_events_are_ordered_by_date_then_type() -> None:
    d = _day(0)
    trip = CalTrip(title="T", start_date=date(2026, 7, 10))
    lodging = CalLodging(id=uuid.uuid4(), place_name="H", day_ids=[d.id], updated_at=STAMP)
    b = _booking(starts_at=datetime(2026, 7, 10, 8, 0, tzinfo=UTC))
    early = _booking(starts_at=datetime(2026, 7, 1, 8, 0, tzinfo=UTC))
    uids = [
        line
        for line in _unfold(
            build_ics(_content([b, early], days=[d], lodgings=[lodging], trip=trip))
        )
        if line.startswith("UID:")
    ]
    assert uids == [f"UID:{x}@rumbo" for x in (early.id, d.id, lodging.id, b.id)]


# Every content-line name the builder may emit. An injected property shows up as a name outside it.
_PROPERTY_NAMES = {
    "BEGIN",
    "END",
    "VERSION",
    "PRODID",
    "CALSCALE",
    "X-WR-CALNAME",
    "REFRESH-INTERVAL",
    "X-PUBLISHED-TTL",
    "UID",
    "DTSTAMP",
    "LAST-MODIFIED",
    "DTSTART",
    "DTEND",
    "SUMMARY",
    "DESCRIPTION",
    "LOCATION",
    "TZID",
    "TZOFFSETFROM",
    "TZOFFSETTO",
    "TZNAME",
}
_EVIL = "x\r\nX-EVIL:1\rX-EVIL:2\nX-EVIL:3"


def _property_names(ics: str) -> set[str]:
    """Unfolds, then splits on every kind of line break (not only CRLF), so a bare CR or LF in a
    value would show up as its own property line."""
    unfolded = ics.removesuffix("\r\n").replace("\r\n ", "")
    names: set[str] = set()
    for line in re.split(r"\r\n|\r|\n", unfolded):
        match = re.match(r"([A-Za-z][A-Za-z0-9-]*)[;:]", line)
        assert match is not None, f"not a content line: {line!r}"
        names.add(match.group(1))
    return names


def _transition(lines: list[str], dtstart: str) -> list[str]:
    """The VTIMEZONE component whose DTSTART is `dtstart` (empty when there is none)."""
    marker = f"DTSTART:{dtstart}"
    if marker not in lines:
        return []
    i = lines.index(marker)
    begin = lines[i - 1]
    kind = begin.removeprefix("BEGIN:")
    end = lines.index(f"END:{kind}", i)
    return lines[i - 1 : end + 1]


_ESCAPED = "x\\nX-EVIL:1\\nX-EVIL:2\\nX-EVIL:3"
_BOOKING_FIELDS = {
    "booking_timezone": {"start_zone": _EVIL},
    "booking_provider": {"provider": _EVIL},
    "booking_location": {"location": _EVIL},
    "booking_type": {"type": _EVIL},
}


def _injection_content(field: str) -> CalendarContent:
    trip_title = _EVIL if field == "trip_title" else "Portugal"
    origin = _EVIL if field == "origin_name" else None
    trip = CalTrip(title=trip_title, start_date=date(2026, 9, 1), origin_name=origin)
    day = _day(
        0,
        title=_EVIL if field == "day_title" else None,
        stay_place_name=_EVIL if field == "stay_place_name" else None,
        stop_names=[_EVIL if field == "stop_name" else "Alfama"],
    )
    lodging = CalLodging(
        id=uuid.uuid4(),
        place_name=_EVIL if field == "lodging_place" else "Hotel Sol",
        day_ids=[day.id],
        updated_at=STAMP,
    )
    bookings = [_booking(**_BOOKING_FIELDS[field])] if field in _BOOKING_FIELDS else []
    return CalendarContent(trip=trip, days=[day], lodgings=[lodging], bookings=bookings)


@pytest.mark.parametrize(
    ("field", "property_name"),
    [
        ("trip_title", "X-WR-CALNAME"),
        ("day_title", "SUMMARY"),
        ("stay_place_name", "SUMMARY"),
        ("stop_name", "DESCRIPTION"),
        ("origin_name", "DESCRIPTION"),
        ("lodging_place", "SUMMARY"),
        ("booking_provider", "SUMMARY"),
        ("booking_location", "LOCATION"),
        ("booking_type", "SUMMARY"),
        ("booking_timezone", None),
    ],
)
def test_crlf_and_property_line_in_any_text_field_cannot_inject_a_property(
    field: str, property_name: str | None
) -> None:
    ics = build_ics(_injection_content(field))
    names = _property_names(ics)
    assert "X-EVIL" not in names
    assert names <= _PROPERTY_NAMES, sorted(names - _PROPERTY_NAMES)
    lines = _unfold(ics)
    if property_name is None:
        # The zone is rejected before any escaping, so the event falls back to UTC.
        assert "DTSTART:20260710T080000Z" in lines
        assert not any(line.startswith("BEGIN:VTIMEZONE") for line in lines)
        assert "X-EVIL" not in "\n".join(lines)
    else:
        # The escaped value is present in the property it belongs to.
        assert any(line.startswith(f"{property_name}:") and _ESCAPED in line for line in lines), (
            f"{_ESCAPED} not in {property_name}"
        )


@pytest.mark.parametrize("zone_field", ["start_zone", "end_zone"])
def test_booking_zone_with_crlf_falls_back_to_utc(zone_field: str) -> None:
    # ZoneInfo rejects the key, so the builder writes UTC instead of a TZID.
    b = _booking(**{zone_field: _EVIL})
    ics = build_ics(_content([b]))
    lines = _unfold(ics)
    assert "DTSTART:20260710T080000Z" in lines
    assert "DTEND:20260710T100000Z" in lines
    assert not any(line.startswith("BEGIN:VTIMEZONE") for line in lines)
    assert "X-EVIL" not in _property_names(ics)


def test_vtimezone_for_event_across_new_year_has_transitions_of_both_years() -> None:
    b = _booking(
        starts_at=datetime(2026, 12, 31, 22, 0, tzinfo=UTC),
        ends_at=datetime(2027, 1, 1, 5, 0, tzinfo=UTC),
        start_zone="Europe/Berlin",
    )
    lines = _unfold(build_ics(_content([b])))
    assert "DTSTART;TZID=Europe/Berlin:20261231T230000" in lines
    assert "DTEND;TZID=Europe/Berlin:20270101T060000" in lines
    assert lines.count("BEGIN:VTIMEZONE") == 1
    # Derived from zoneinfo: last Sunday of March and October, transitions at 01:00 UTC.
    assert _transition(lines, "20260329T020000") == [
        "BEGIN:DAYLIGHT",
        "DTSTART:20260329T020000",
        "TZOFFSETFROM:+0100",
        "TZOFFSETTO:+0200",
        "TZNAME:CEST",
        "END:DAYLIGHT",
    ]
    assert _transition(lines, "20261025T030000") == [
        "BEGIN:STANDARD",
        "DTSTART:20261025T030000",
        "TZOFFSETFROM:+0200",
        "TZOFFSETTO:+0100",
        "TZNAME:CET",
        "END:STANDARD",
    ]
    assert _transition(lines, "20270328T020000") == [
        "BEGIN:DAYLIGHT",
        "DTSTART:20270328T020000",
        "TZOFFSETFROM:+0100",
        "TZOFFSETTO:+0200",
        "TZNAME:CEST",
        "END:DAYLIGHT",
    ]
    assert _transition(lines, "20271031T030000") == [
        "BEGIN:STANDARD",
        "DTSTART:20271031T030000",
        "TZOFFSETFROM:+0200",
        "TZOFFSETTO:+0100",
        "TZNAME:CET",
        "END:STANDARD",
    ]


def test_australia_sydney_vtimezone_has_southern_hemisphere_dst_transitions() -> None:
    b = _booking(
        starts_at=datetime(2026, 7, 10, 6, 0, tzinfo=UTC),
        ends_at=datetime(2026, 7, 10, 8, 0, tzinfo=UTC),
        start_zone="Australia/Sydney",
    )
    lines = _unfold(build_ics(_content([b])))
    assert "DTSTART;TZID=Australia/Sydney:20260710T160000" in lines
    assert lines.count("BEGIN:VTIMEZONE") == 1
    # Derived from zoneinfo: DST ends on the first Sunday of April (03:00 AEDT -> 02:00 AEST)
    # and starts on the first Sunday of October (02:00 AEST -> 03:00 AEDT).
    assert _transition(lines, "20260405T030000") == [
        "BEGIN:STANDARD",
        "DTSTART:20260405T030000",
        "TZOFFSETFROM:+1100",
        "TZOFFSETTO:+1000",
        "TZNAME:AEST",
        "END:STANDARD",
    ]
    assert _transition(lines, "20261004T020000") == [
        "BEGIN:DAYLIGHT",
        "DTSTART:20261004T020000",
        "TZOFFSETFROM:+1000",
        "TZOFFSETTO:+1100",
        "TZNAME:AEDT",
        "END:DAYLIGHT",
    ]


def test_transport_summary_has_number_and_route() -> None:
    b = _booking(
        type="flight", number="LH714", from_name="Berlin", to_name="Tokyo", location="Berlin"
    )
    assert "SUMMARY:LH714 · Berlin → Tokyo" in _unfold(build_ics(_content([b])))


def test_transport_summary_without_number_is_the_route_without_places_old_title() -> None:
    route = _booking(type="train", from_name="Lisboa", to_name="Porto", provider="CP")
    bare = _booking(type="train", provider="CP", from_name="Lisboa")
    lines = _unfold(build_ics(_content([route, bare])))
    assert "SUMMARY:Lisboa → Porto" in lines
    assert "SUMMARY:Train: CP" in lines


def test_non_transport_booking_ignores_route_fields() -> None:
    b = _booking(type="activity", provider="Tour", from_name="A", to_name="B", number="X1")
    assert "SUMMARY:Activity: Tour" in _unfold(build_ics(_content([b])))
