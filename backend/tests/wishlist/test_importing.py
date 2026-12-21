"""Pure parser tests for the Google Takeout wishlist import (no DB, no network)."""

import math
from pathlib import Path

import pytest

from rumbo.wishlist import importing
from rumbo.wishlist.importing import ImportError as WishlistImportError
from rumbo.wishlist.importing import ImportRow, parse_import

FIXTURES = Path(__file__).parent / "fixtures"


def load(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def code_of(filename: str, data: bytes) -> str:
    with pytest.raises(WishlistImportError) as exc:
        parse_import(filename, data)
    return exc.value.code


def kml(*placemarks: str) -> bytes:
    body = "".join(placemarks)
    return (
        f'<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2">'
        f"<Document>{body}</Document></kml>"
    ).encode()


def placemark(name: str, coords: str = "1,2") -> str:
    point = f"<Point><coordinates>{coords}</coordinates></Point>"
    return f"<Placemark><name>{name}</name>{point}</Placemark>"


# --- CSV ---------------------------------------------------------------


def test_parses_takeout_csv_with_bom_crlf_and_quoted_newlines() -> None:
    rows = parse_import("Saved.csv", load("takeout.csv"))
    assert [r.name for r in rows] == ["Cafe, Central", "Park Guell", "No Coords"]
    assert rows[0].note == "Best flat white\nopen late"


def test_csv_uses_explicit_url_coordinates_and_never_fetches() -> None:
    rows = parse_import("Saved.csv", load("takeout.csv"))
    assert (rows[0].lat, rows[0].lon) == (48.2082, 16.3738)
    assert (rows[1].lat, rows[1].lon) == (41.4145, 2.1527)
    assert (rows[2].lat, rows[2].lon) == (None, None)


def test_csv_drops_rows_without_title() -> None:
    rows = parse_import("a.csv", load("takeout.csv"))
    assert all(r.name for r in rows)
    assert len(rows) == 3


def test_csv_tolerates_missing_optional_columns() -> None:
    rows = parse_import("a.csv", load("minimal.csv"))
    assert [r.name for r in rows] == ["Only Title", "Second"]
    assert rows[0].note is None


def test_csv_without_title_column_is_malformed() -> None:
    assert code_of("a.csv", b"Name,URL\nx,y\n") == "malformed_file"


def test_csv_header_only_is_empty_file() -> None:
    assert code_of("a.csv", load("header_only.csv")) == "empty_file"


def test_zero_bytes_is_empty_file() -> None:
    assert code_of("a.csv", b"") == "empty_file"


def test_csv_with_only_untitled_rows_is_empty_file() -> None:
    assert code_of("a.csv", b"Title,Note\n,only a note\n") == "empty_file"


def test_csv_non_utf8_is_malformed() -> None:
    assert code_of("a.csv", b"Title\n\xff\xfe\xfa\n") == "malformed_file"


def test_csv_binary_junk_is_malformed() -> None:
    assert code_of("a.csv", bytes(range(256)) * 4) == "malformed_file"


def test_csv_out_of_range_url_coordinates_are_dropped() -> None:
    data = b"Title,URL\nA,https://www.google.com/maps/search/95.5,200.1\nB,https://x/@-91,10\n"
    rows = parse_import("a.csv", data)
    assert [(r.lat, r.lon) for r in rows] == [(None, None), (None, None)]


def test_csv_too_many_rows() -> None:
    lines = "".join(f"P{i}\n" for i in range(importing.MAX_ROWS + 1))
    assert code_of("a.csv", ("Title\n" + lines).encode()) == "too_many_rows"


def test_csv_exactly_max_rows_is_accepted() -> None:
    lines = "".join(f"P{i}\n" for i in range(importing.MAX_ROWS))
    assert len(parse_import("a.csv", ("Title\n" + lines).encode())) == importing.MAX_ROWS


def test_csv_overlong_name_and_note_are_truncated_and_controls_stripped() -> None:
    long_name = "n" * 500
    long_note = "z" * 5000
    data = f'Title,Note\n"  {long_name}\x07  ",{long_note}\n'.encode()
    (row,) = parse_import("a.csv", data)
    assert len(row.name) == importing.MAX_NAME_LEN
    assert row.note is not None
    assert len(row.note) == importing.MAX_NOTE_LEN
    assert "\x07" not in row.name


def test_csv_does_not_treat_formula_or_html_titles_specially() -> None:
    (row,) = parse_import("a.csv", b"Title\n<script>x</script>\n")
    assert row.name == "<script>x</script>"


# --- KML ---------------------------------------------------------------


def test_parses_nested_kml_with_points_and_no_point_placemarks() -> None:
    rows = parse_import("Saved.kml", load("nested.kml"))
    assert [r.name for r in rows] == [
        "Miradouro da Senhora do Monte",
        "Pasteis de Belem",
        "Some area",
    ]
    assert (rows[0].lat, rows[0].lon) == (38.7189, -9.1327)
    assert (rows[1].lat, rows[1].lon) == (38.6975, -9.2033)
    assert (rows[2].lat, rows[2].lon) == (None, None)
    assert rows[2].note == "no point here"


def test_kml_description_html_is_stripped_to_text() -> None:
    rows = parse_import("a.kml", load("nested.kml"))
    assert rows[0].note is not None
    assert "<" not in rows[0].note
    assert "Great view" in rows[0].note
    assert "at sunset & more" in rows[0].note


def test_kml_without_namespace_and_with_bom() -> None:
    data = (
        b"\xef\xbb\xbf<kml><Placemark><name>X</name>"
        b"<Point><coordinates>10,20</coordinates></Point></Placemark></kml>"
    )
    (row,) = parse_import("a.kml", data)
    assert (row.lat, row.lon) == (20.0, 10.0)


@pytest.mark.parametrize(
    "coords",
    ["200,10", "10,95", "nan,5", "inf,5", "abc", "5", ""],
)
def test_kml_bad_coordinates_keep_name_without_position(coords: str) -> None:
    (row,) = parse_import("a.kml", kml(placemark("Spot", coords)))
    assert row.name == "Spot"
    assert (row.lat, row.lon) == (None, None)


def test_kml_overlong_name_is_truncated() -> None:
    (row,) = parse_import("a.kml", kml(placemark("x" * 1000)))
    assert len(row.name) == importing.MAX_NAME_LEN


def test_kml_with_no_placemarks_is_empty_file() -> None:
    assert code_of("a.kml", kml()) == "empty_file"


def test_kml_too_many_placemarks() -> None:
    data = kml(*(placemark(f"P{i}") for i in range(importing.MAX_ROWS + 1)))
    assert code_of("a.kml", data) == "too_many_rows"


def test_kml_billion_laughs_is_malformed_without_expansion() -> None:
    data = b"""<?xml version="1.0"?>
<!DOCTYPE lolz [
 <!ENTITY lol "lol">
 <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
 <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
 <!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">
]>
<kml><Placemark><name>&lol4;</name></Placemark></kml>"""
    assert code_of("a.kml", data) == "malformed_file"


@pytest.mark.parametrize("target", ["file:///etc/passwd", "http://127.0.0.1:9/x"])
def test_kml_external_entity_is_malformed(target: str) -> None:
    data = (
        f'<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "{target}">]>'
        "<kml><Placemark><name>&x;</name></Placemark></kml>"
    ).encode()
    assert code_of("a.kml", data) == "malformed_file"


def test_kml_plain_doctype_is_malformed() -> None:
    data = b'<?xml version="1.0"?><!DOCTYPE kml><kml><Placemark><name>A</name></Placemark></kml>'
    assert code_of("a.kml", data) == "malformed_file"


def test_kml_truncated_xml_is_malformed() -> None:
    assert code_of("a.kml", load("nested.kml")[:200]) == "malformed_file"


def test_kml_binary_junk_is_malformed() -> None:
    assert code_of("a.kml", bytes(range(1, 256)) * 4) == "malformed_file"


def test_kml_text_that_is_not_xml_is_malformed() -> None:
    assert code_of("a.kml", b"Title,Note\nA,B\n") == "malformed_file"


def test_kml_too_deeply_nested_is_malformed() -> None:
    depth = importing.MAX_XML_DEPTH + 5
    data = ("<kml>" + "<Folder>" * depth + "</Folder>" * depth + "</kml>").encode()
    assert code_of("a.kml", data) == "malformed_file"


def test_kml_too_many_elements_is_malformed() -> None:
    data = ("<kml>" + "<a/>" * (importing.MAX_XML_ELEMENTS + 1) + "</kml>").encode()
    assert code_of("a.kml", data) == "malformed_file"


def test_kml_wide_file_is_rejected_before_the_whole_tree_is_built(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built: list[str] = []
    original = importing._GuardedBuilder.start

    def counting(self: object, tag: object, attrs: object) -> object:
        built.append(str(tag))
        return original(self, tag, attrs)  # type: ignore[arg-type]

    monkeypatch.setattr(importing._GuardedBuilder, "start", counting)
    total = 5 * importing.MAX_XML_ELEMENTS
    data = ("<kml>" + "<a/>" * total + "</kml>").encode()
    assert code_of("a.kml", data) == "malformed_file"
    assert len(built) <= importing.MAX_XML_ELEMENTS + 1


def test_kml_deep_file_is_rejected_before_the_whole_tree_is_built(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built: list[str] = []
    original = importing._GuardedBuilder.start

    def counting(self: object, tag: object, attrs: object) -> object:
        built.append(str(tag))
        return original(self, tag, attrs)  # type: ignore[arg-type]

    monkeypatch.setattr(importing._GuardedBuilder, "start", counting)
    depth = 10_000
    data = ("<kml>" + "<f>" * depth + "</f>" * depth + "</kml>").encode()
    assert code_of("a.kml", data) == "malformed_file"
    assert len(built) <= importing.MAX_XML_DEPTH + 1


def test_kml_entities_and_dtds_are_refused_by_defusedxml() -> None:
    from defusedxml import DTDForbidden, EntitiesForbidden

    entity = (
        b'<?xml version="1.0"?><!DOCTYPE kml [<!ENTITY a "aaaa">]>'
        b"<kml><Placemark><name>&a;</name></Placemark></kml>"
    )
    with pytest.raises(DTDForbidden):
        importing._parse_tree(entity)
    external = (
        b'<?xml version="1.0"?><!DOCTYPE kml SYSTEM "http://example.com/x.dtd">'
        b"<kml><Placemark><name>x</name></Placemark></kml>"
    )
    with pytest.raises(DTDForbidden):
        importing._parse_tree(external)
    assert issubclass(EntitiesForbidden, Exception)
    assert code_of("a.kml", entity) == "malformed_file"
    assert code_of("a.kml", external) == "malformed_file"


def test_kml_predefined_and_numeric_character_references_still_parse() -> None:
    (row,) = parse_import("a.kml", kml(placemark("Tom &amp; Jerry &#x41;&#66;")))
    assert row.name == "Tom & Jerry AB"


def test_kml_unknown_encoding_is_malformed() -> None:
    assert code_of("a.kml", b'<?xml version="1.0" encoding="foo"?><kml/>') == "malformed_file"


def test_kml_whitespace_heavy_description_keeps_the_real_text() -> None:
    desc = "<p>" + "   \n" * 1500 + "</p><p>REAL TEXT</p>"
    data = kml(
        f"<Placemark><name>A</name><description><![CDATA[{desc}]]></description></Placemark>"
    )
    (row,) = parse_import("a.kml", data)
    assert row.note == "REAL TEXT"


def test_kml_pretty_printed_markup_heavy_description_keeps_the_real_text() -> None:
    rows = "".join(
        f'<tr>\n    <td class="c{i}">\n      cell {i}\n    </td>\n</tr>\n' for i in range(400)
    )
    desc = f"<table>\n{rows}</table>"
    data = kml(
        f"<Placemark><name>A</name><description><![CDATA[{desc}]]></description></Placemark>"
    )
    (row,) = parse_import("a.kml", data)
    assert row.note is not None
    assert row.note.startswith("cell 0\ncell 1")
    assert len(row.note) == importing.MAX_NOTE_LEN


def test_line_and_paragraph_separators_act_like_newlines() -> None:
    (row,) = parse_import(
        "a.kml",
        kml(
            "<Placemark><name>A\u2028B\u2029C</name><description>x\u2028y</description></Placemark>"
        ),
    )
    assert row.name == "A B C"
    assert row.note == "x\ny"


def test_names_lose_deprecated_format_characters() -> None:
    (row,) = parse_import("a.kml", kml(placemark("A\u206a\u206b\u206c\u206d\u206e\u206fB")))
    assert row.name == "AB"


def test_csv_note_over_the_limit_is_cut_to_exactly_the_limit() -> None:
    note = "x" * (importing.MAX_NOTE_LEN + 500)
    (row,) = parse_import("a.csv", f"Title,Note\nA,{note}\n".encode())
    assert row.note is not None
    assert len(row.note) == importing.MAX_NOTE_LEN


def test_kml_oversized_description_is_truncated_without_parsing_all_of_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fed: list[int] = []
    original = importing._TextExtractor.feed

    def counting(self: importing._TextExtractor, data: str) -> None:
        fed.append(len(data))
        original(self, data)

    monkeypatch.setattr(importing._TextExtractor, "feed", counting)
    desc = "<p>" + "abcdef " * 100_000 + "</p>"
    data = kml(
        f"<Placemark><name>A</name><description><![CDATA[{desc}]]></description></Placemark>"
    )
    (row,) = parse_import("a.kml", data)
    assert row.note is not None
    assert len(row.note) == importing.MAX_NOTE_LEN
    assert sum(fed) < len(desc) // 4


def test_csv_field_over_the_csv_limit_is_malformed() -> None:
    big = "x" * (200 * 1024)
    assert code_of("a.csv", f'Title,Note\nA,"{big}"\n'.encode()) == "malformed_file"


def test_names_lose_bidi_controls_and_invisible_characters() -> None:
    raw = "\u202eCafe\u200b \u2066Bar\u2069\u200e\ufeff\u00ad\u2060"
    (row,) = parse_import("a.kml", kml(placemark(raw)))
    assert row.name == "Cafe Bar"


def test_names_keep_joiners_needed_by_scripts_and_emoji() -> None:
    persian = "می\u200cخواهم"  # ZWNJ
    hindi = "क\u094d\u200dष"  # ZWJ after virama
    family = "\U0001f468\u200d\U0001f469\u200d\U0001f467"
    for name in (persian, hindi, family):
        (row,) = parse_import("a.kml", kml(placemark(name)))
        assert row.name == name


# --- detection and limits ----------------------------------------------


@pytest.mark.parametrize("name", ["a.kmz", "a.geojson", "a.json", "a.txt", "noext", ""])
def test_unsupported_extensions(name: str) -> None:
    assert code_of(name, b"Title\nA\n") == "unsupported_format"


def test_zip_content_is_unsupported_even_with_csv_or_kml_name() -> None:
    zipped = b"PK\x03\x04" + b"\x00" * 50
    assert code_of("a.kml", zipped) == "unsupported_format"
    assert code_of("a.csv", zipped) == "unsupported_format"


def test_xml_content_with_csv_name_is_unsupported() -> None:
    assert code_of("a.csv", load("nested.kml")) == "unsupported_format"


def test_extension_is_case_insensitive() -> None:
    assert len(parse_import("SAVED.KML", load("nested.kml"))) == 3
    assert len(parse_import("SAVED.CSV", load("minimal.csv"))) == 2


def test_file_over_two_mb_is_too_large() -> None:
    data = b"Title\n" + b"a" * (importing.MAX_BYTES)
    assert code_of("a.csv", data) == "file_too_large"
    assert code_of("a.kml", data) == "file_too_large"


def test_import_row_rejects_out_of_range_and_non_finite_values() -> None:
    from pydantic import ValidationError

    for lat, lon in [(91, 0), (0, 181), (math.nan, 0), (math.inf, 0), (1, None)]:
        with pytest.raises(ValidationError):
            ImportRow(name="x", lat=lat, lon=lon)
    with pytest.raises(ValidationError):
        ImportRow(name="   ")
