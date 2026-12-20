"""Parse a Google Takeout saved-places export (CSV or KML) into validated rows.

Pure and untrusted-input safe: no database, no network (URLs in the file are
never fetched). XML goes through defusedxml with DTDs and entities refused.
"""

import csv
import io
import math
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from typing import Literal

from defusedxml import DefusedXmlException
from defusedxml import ElementTree as SafeET
from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

MAX_BYTES = 2 * 1024 * 1024
MAX_ROWS = 300
MAX_NAME_LEN = 200
MAX_NOTE_LEN = 2000
MAX_XML_DEPTH = 32
MAX_XML_ELEMENTS = 20_000

ImportErrorCode = Literal[
    "unsupported_format",
    "malformed_file",
    "too_many_rows",
    "file_too_large",
    "empty_file",
]

_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
# Invisible format characters (category Cf) that carry no meaning in a name or
# note and can spoof or hide text: bidi controls (U+061C, U+200E/F, U+202A-E,
# U+2066-9), zero-width space U+200B, word joiner and invisible math operators
# U+2060-4 and U+206A-F, soft hyphen U+00AD, Mongolian vowel separator U+180E, BOM/ZWNBSP
# U+FEFF, interlinear annotation U+FFF9-B and the tag block U+E0000-E007F
# (hidden ASCII text). Kept on purpose: ZWNJ U+200C and ZWJ U+200D (Persian,
# Indic scripts, emoji sequences); variation selectors and combining marks are
# not format characters and stay as well.
_INVISIBLE_CHARS = re.compile(
    "[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f"
    "\ufeff\ufff9-\ufffb\U000e0000-\U000e007f]"
)
# Streaming limits: XML is fed in chunks and the description is fed to the HTML
# parser only until it has produced enough text.
_XML_CHUNK = 4096
_HTML_CHUNK = 16 * 1024
# Raw description input is cut at 512 KB (a quarter of MAX_BYTES, 256x the note
# limit): pretty-printed tables or inline styles spend far more characters on
# markup and whitespace than on text, so a tight multiple would lose real text.
_HTML_MAX_INPUT = 512 * 1024
_NUMBER = r"-?\d{1,3}(?:\.\d+)?"
_URL_COORDS = (
    re.compile(rf"@({_NUMBER}),({_NUMBER})"),
    re.compile(rf"/maps/search/({_NUMBER}),\+?({_NUMBER})"),
    re.compile(rf"!3d({_NUMBER})!4d({_NUMBER})"),
)


class ImportError(Exception):  # noqa: A001 - the typed error of this module
    def __init__(self, code: ImportErrorCode) -> None:
        super().__init__(code)
        self.code: ImportErrorCode = code


def _clean(value: str, *, keep_newlines: bool = False) -> str:
    value = value.replace("\r\n", "\n").replace("\r", "\n").replace("\u2028", "\n")
    value = value.replace("\u2029", "\n")
    if not keep_newlines:
        value = value.replace("\n", " ").replace("\t", " ")
    return _INVISIBLE_CHARS.sub("", _CONTROL_CHARS.sub("", value)).strip()


class ImportRow(BaseModel):
    name: str = Field(min_length=1, max_length=MAX_NAME_LEN)
    note: str | None = Field(default=None, max_length=MAX_NOTE_LEN)
    lat: float | None = Field(default=None, ge=-90, le=90, allow_inf_nan=False)
    lon: float | None = Field(default=None, ge=-180, le=180, allow_inf_nan=False)

    @field_validator("name", mode="before")
    @classmethod
    def _name(cls, v: object) -> object:
        return _clean(v)[:MAX_NAME_LEN].strip() if isinstance(v, str) else v

    @field_validator("note", mode="before")
    @classmethod
    def _note(cls, v: object) -> object:
        if not isinstance(v, str):
            return v
        return _clean(v, keep_newlines=True)[:MAX_NOTE_LEN].strip() or None

    @model_validator(mode="after")
    def _both_or_none(self) -> ImportRow:
        if (self.lat is None) != (self.lon is None):
            raise ValueError("lat and lon must be given together")
        return self


def _row(name: str, note: str | None, lat: float | None, lon: float | None) -> ImportRow | None:
    """Build a row; unusable coordinates are dropped, a missing name drops the row."""
    if lat is None or lon is None or not (math.isfinite(lat) and math.isfinite(lon)):
        lat = lon = None
    elif not (-90 <= lat <= 90 and -180 <= lon <= 180):
        lat = lon = None
    try:
        return ImportRow(name=name, note=note, lat=lat, lon=lon)
    except ValidationError:
        return None


def _to_float(value: str) -> float | None:
    try:
        return float(value)
    except ValueError:
        return None


def parse_import(filename: str, data: bytes) -> list[ImportRow]:
    if len(data) > MAX_BYTES:
        raise ImportError("file_too_large")
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in ("csv", "kml"):
        raise ImportError("unsupported_format")
    if not data.strip():
        raise ImportError("empty_file")
    if data.startswith(b"PK\x03\x04"):
        raise ImportError("unsupported_format")
    head = data.lstrip(b"\xef\xbb\xbf \t\r\n")[:1]
    if ext == "csv":
        if head == b"<":
            raise ImportError("unsupported_format")
        rows = _parse_csv(data)
    else:
        if head != b"<":
            raise ImportError("malformed_file")
        rows = _parse_kml(data)
    if not rows:
        raise ImportError("empty_file")
    return rows


# --- CSV ---------------------------------------------------------------


def _url_coordinates(url: str) -> tuple[float | None, float | None]:
    for pattern in _URL_COORDS:
        match = pattern.search(url)
        if match:
            return _to_float(match.group(1)), _to_float(match.group(2))
    return None, None


def _parse_csv(data: bytes) -> list[ImportRow]:
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ImportError("malformed_file") from None
    if "\x00" in text:
        raise ImportError("malformed_file")
    try:
        reader = csv.reader(io.StringIO(text, newline=""))
        header = next(reader, None)
        if header is None:
            raise ImportError("empty_file")
        cols = {h.strip().lower(): i for i, h in enumerate(header)}
        if "title" not in cols:
            raise ImportError("malformed_file")

        def cell(record: list[str], key: str) -> str:
            i = cols.get(key)
            return record[i] if i is not None and i < len(record) else ""

        rows: list[ImportRow] = []
        count = 0
        for record in reader:
            if not any(c.strip() for c in record):
                continue
            count += 1
            if count > MAX_ROWS:
                raise ImportError("too_many_rows")
            lat, lon = _url_coordinates(cell(record, "url"))
            note = cell(record, "note") or cell(record, "comment")
            row = _row(cell(record, "title"), note, lat, lon)
            if row is not None:
                rows.append(row)
        return rows
    except csv.Error:
        raise ImportError("malformed_file") from None


# --- KML ---------------------------------------------------------------


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        self.parts.append(data)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in ("br", "p", "div", "li", "tr"):
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("p", "div", "li", "tr"):
            self.parts.append("\n")


def _collapse(parts: list[str]) -> str:
    lines = (re.sub(r"[ \t]+", " ", line).strip() for line in "".join(parts).split("\n"))
    return "\n".join(line for line in lines if line)


def _html_to_text(html: str) -> str:
    parser = _TextExtractor()
    try:
        # Stop once the collapsed text (what a note keeps) is long enough; the
        # rest is cut off anyway. Whitespace and markup do not count.
        html = html[:_HTML_MAX_INPUT]
        for start in range(0, len(html), _HTML_CHUNK):
            parser.feed(html[start : start + _HTML_CHUNK])
            if len(_collapse(parser.parts)) > MAX_NOTE_LEN + 1:
                break
        else:
            parser.close()
    except Exception:  # noqa: BLE001 - stdlib parser on hostile input: fall back to raw text
        return html[:MAX_NOTE_LEN]
    return _collapse(parser.parts)


def _local(tag: object) -> str:
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


class _GuardedBuilder(ET.TreeBuilder):
    """Tree builder that enforces depth and element count while parsing.

    Raising from `start` aborts the parse, so a hostile file never builds more
    than the limit's worth of elements (no recursion, counters only).
    """

    def __init__(self) -> None:
        super().__init__()
        self._elements = 0
        self._depth = 0

    def start(self, tag: str, attrs: dict[str, str]) -> ET.Element:
        self._elements += 1
        self._depth += 1
        if self._depth > MAX_XML_DEPTH or self._elements > MAX_XML_ELEMENTS:
            raise ImportError("malformed_file")
        return super().start(tag, attrs)

    def end(self, tag: str) -> ET.Element:
        self._depth -= 1
        return super().end(tag)


def _parse_tree(data: bytes) -> ET.Element:
    builder = _GuardedBuilder()
    parser = SafeET.DefusedXMLParser(target=builder, forbid_dtd=True)
    for start in range(0, len(data), _XML_CHUNK):
        parser.feed(data[start : start + _XML_CHUNK])
    root = parser.close()
    if not isinstance(root, ET.Element):
        raise ImportError("malformed_file")
    return root


def _point(placemark: ET.Element) -> tuple[float | None, float | None]:
    for el in placemark.iter():
        if _local(el.tag) != "Point":
            continue
        for coords in el.iter():
            if _local(coords.tag) == "coordinates":
                parts = (coords.text or "").strip().split(",")
                if len(parts) < 2:
                    return None, None
                lon, lat = _to_float(parts[0].strip()), _to_float(parts[1].strip())
                return lat, lon
        return None, None
    return None, None


def _parse_kml(data: bytes) -> list[ImportRow]:
    try:
        root = _parse_tree(data)
    except ET.ParseError, DefusedXmlException, ValueError, LookupError:
        raise ImportError("malformed_file") from None
    placemarks = [el for el in root.iter() if _local(el.tag) == "Placemark"]
    if len(placemarks) > MAX_ROWS:
        raise ImportError("too_many_rows")
    rows: list[ImportRow] = []
    for pm in placemarks:
        name = note = ""
        for child in pm:
            tag = _local(child.tag)
            if tag == "name" and not name:
                name = child.text or ""
            elif tag == "description" and not note:
                note = _html_to_text(child.text or "")
        lat, lon = _point(pm)
        row = _row(name, note, lat, lon)
        if row is not None:
            rows.append(row)
    return rows
