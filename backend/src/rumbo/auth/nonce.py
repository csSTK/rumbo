"""The login nonce cookie that binds a mailed link to the requesting browser.

The value is `<nonce>.<issued-at>.<HMAC>`. Whether a link request keeps the nonce is decided by
this signature and age alone, never by the database: otherwise the answer's cookie would show
whether a link row exists, and with it whether the address is known. Only the nonce part is
hashed into `magic_link_tokens`.
"""

import hashlib
import hmac
import re
import secrets
import time

from rumbo.auth.service import MAGIC_LINK_TTL
from rumbo.config import Settings

NONCE_COOKIE = "rumbo_login_nonce"

_NONCE = r"[A-Za-z0-9_-]{43}"
_SIGNED_RE = re.compile(rf"({_NONCE})\.([0-9]{{1,12}})\.([0-9a-f]{{64}})")
# What the previous version set: still read, so that links mailed before a deploy keep working.
_BARE_RE = re.compile(_NONCE)


def _now() -> float:
    return time.time()


def _signature(settings: Settings, nonce: str, issued_at: str) -> str:
    key = settings.require_secret_key().encode()
    message = f"login-nonce-cookie:{nonce}.{issued_at}".encode()
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def _parse(settings: Settings, value: str | None) -> tuple[str, int | None] | None:
    """The cookie's nonce and, when the value carries a valid signature, its issue time."""
    if value is None:
        return None
    if _BARE_RE.fullmatch(value):
        return value, None
    signed = _SIGNED_RE.fullmatch(value)
    if signed is None:
        return None
    nonce, issued_at, signature = signed.groups()
    if not hmac.compare_digest(signature, _signature(settings, nonce, issued_at)):
        return None
    return nonce, int(issued_at)


def read_nonce(settings: Settings, value: str | None) -> str | None:
    """The nonce to look a link up with. An unsigned one is accepted here: the nonce itself is
    the secret, and only its hash on the link row gives it any power."""
    parsed = _parse(settings, value)
    return parsed[0] if parsed else None


def issue_cookie(settings: Settings, value: str | None) -> tuple[str, str]:
    """The nonce for a new link and the cookie value to set. The presented nonce is kept (so
    earlier links stay usable) only when this server signed it less than MAGIC_LINK_TTL ago;
    anything else, e.g. one planted by a sibling subdomain, is replaced."""
    now = int(_now())
    parsed = _parse(settings, value)
    if (
        parsed is not None
        and parsed[1] is not None
        and now - parsed[1] < MAGIC_LINK_TTL.total_seconds()
    ):
        nonce = parsed[0]
    else:
        nonce = secrets.token_urlsafe(32)
    return nonce, f"{nonce}.{now}.{_signature(settings, nonce, str(now))}"
