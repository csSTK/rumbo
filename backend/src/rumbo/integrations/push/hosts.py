"""The push services a subscription may point at. A browser's PushManager only hands out
endpoints of its vendor's push service, so a real subscription always matches one of these;
anything else would make the server POST to a host the user chose. One list, used when a
subscription is saved and again when it is delivered."""

import re
from urllib.parse import urlsplit

# `*.` = any subdomain of the suffix (never the bare suffix). Chrome/Edge/Opera/Samsung use FCM,
# Firefox autopush, Safari Apple's web push, legacy Edge/Windows WNS.
KNOWN_PUSH_HOSTS: tuple[str, ...] = (
    "fcm.googleapis.com",
    "*.push.services.mozilla.com",
    "*.push.apple.com",
    "*.notify.windows.com",
)

_HOSTNAME = re.compile(r"[a-z0-9-]+(\.[a-z0-9-]+)*")


def _host_is_known(host: str) -> bool:
    if not _HOSTNAME.fullmatch(host):
        return False  # IP literals, trailing dots, IDN and anything odd
    for pattern in KNOWN_PUSH_HOSTS:
        if pattern.startswith("*."):
            if host.endswith(pattern[1:]):  # ".push.apple.com"
                return True
        elif host == pattern:
            return True
    return False


def is_known_push_endpoint(endpoint: str) -> bool:
    """True for an https URL (default port, no credentials) on a known push service host."""
    if not endpoint or any(c.isspace() for c in endpoint):
        return False
    try:
        parts = urlsplit(endpoint)
        host = parts.hostname
        port = parts.port
    except ValueError:
        return False
    if parts.scheme != "https" or not host or parts.username or parts.password:
        return False
    if port not in (None, 443):
        return False
    return _host_is_known(host)
