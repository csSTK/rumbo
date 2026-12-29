"""Cleaning of user-visible free text shared by imports, schemas and sync."""

import re
from typing import Any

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


def clean_text(value: str, *, keep_newlines: bool = False) -> str:
    """Strip control and invisible format characters; names on one line, notes keep line breaks."""
    value = value.replace("\r\n", "\n").replace("\r", "\n").replace("\u2028", "\n")
    value = value.replace("\u2029", "\n")
    if not keep_newlines:
        value = value.replace("\n", " ").replace("\t", " ")
    return _INVISIBLE_CHARS.sub("", _CONTROL_CHARS.sub("", value)).strip()


# U+0000 cannot be stored by PostgreSQL (text and jsonb) and a lone surrogate cannot be encoded
# as UTF-8, so either one ends in a database error. One rule for all of them: API requests with
# one are refused (`UnstorableTextMiddleware`), sync pushes and AI output are cleaned.
_UNSTORABLE_CHARS = re.compile("[\x00\ud800-\udfff]")


def has_unstorable_text(value: object) -> bool:
    """True when a string (or any string key or value nested in a dict or list) holds U+0000 or a
    lone surrogate."""
    if isinstance(value, str):
        return _UNSTORABLE_CHARS.search(value) is not None
    if isinstance(value, dict):
        return any(has_unstorable_text(k) or has_unstorable_text(v) for k, v in value.items())
    if isinstance(value, list):
        return any(has_unstorable_text(v) for v in value)
    return False


def strip_unstorable_text(value: Any) -> Any:
    """The same value without U+0000 and lone surrogates in any nested string or key."""
    if isinstance(value, str):
        return _UNSTORABLE_CHARS.sub("", value)
    if isinstance(value, dict):
        return {strip_unstorable_text(k): strip_unstorable_text(v) for k, v in value.items()}
    if isinstance(value, list):
        return [strip_unstorable_text(v) for v in value]
    return value
