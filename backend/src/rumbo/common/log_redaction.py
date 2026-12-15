"""Keep secret URL tokens (share, invite and calendar links, magic links) out of access logs."""

import logging
import re

# Matches after any prefix (uvicorn --root-path, path-prefixing proxies): /x/api/shared/TOKEN
_PATH_TOKEN = re.compile(r"(/(?:[^/?#\s]+/)*?(?:api/)?shared/)[^/?#\s]+")
_CALENDAR_TOKEN = re.compile(r"(/(?:[^/?#\s]+/)*?(?:api/)?calendar/)[^/?#\s]+")
_JOIN_TOKEN = re.compile(r"(/(?:[^/?#\s]+/)*?(?:api/)?join/)[^/?#\s]+")
_QUERY_TOKEN = re.compile(r"([?&]token=)[^&#\s]*")
# The Google calendar connect callback carries a one-time code and state in its query string.
_OAUTH_QUERY = re.compile(r"(calendar-account/google/callback)\?\S*")
_REDACTED = "[redacted]"


def redact_path(path: str) -> str:
    path = _OAUTH_QUERY.sub(rf"\g<1>?{_REDACTED}", path)
    path = _PATH_TOKEN.sub(rf"\g<1>{_REDACTED}", path)
    path = _CALENDAR_TOKEN.sub(rf"\g<1>{_REDACTED}", path)
    path = _JOIN_TOKEN.sub(rf"\g<1>{_REDACTED}", path)
    return _QUERY_TOKEN.sub(rf"\g<1>{_REDACTED}", path)


class AccessLogRedactor(logging.Filter):
    """Redacts tokens in the request path of uvicorn access records."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(
                redact_path(a) if isinstance(a, str) and a.startswith("/") else a
                for a in record.args
            )
        return True


def install_access_log_redaction() -> None:
    logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, AccessLogRedactor) for f in logger.filters):
        logger.addFilter(AccessLogRedactor())
