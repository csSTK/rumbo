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
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    if not keep_newlines:
        value = value.replace("\n", " ").replace("\t", " ")
    return _CONTROL_CHARS.sub("", value).strip()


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


def _html_to_text(html: str) -> str:
    parser = _TextExtractor()
    try:
        parser.feed(html)
        parser.close()
    except Exception:  # noqa: BLE001 - stdlib parser on hostile input: fall back to raw text
        return html
    lines = (re.sub(r"[ \t]+", " ", line).strip() for line in "".join(parser.parts).split("\n"))
    return "\n".join(line for line in lines if line)


def _local(tag: object) -> str:
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def _guard(root: ET.Element) -> None:
    """Iterative depth and element-count guard (no recursion on hostile input)."""
    elements = 0
    stack = [(root, 1)]
    while stack:
        el, depth = stack.pop()
        elements += 1
        if depth > MAX_XML_DEPTH or elements > MAX_XML_ELEMENTS:
            raise ImportError("malformed_file")
        stack.extend((child, depth + 1) for child in el)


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
        root = SafeET.fromstring(data, forbid_dtd=True)
    except ET.ParseError, DefusedXmlException, ValueError:
        raise ImportError("malformed_file") from None
    _guard(root)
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
