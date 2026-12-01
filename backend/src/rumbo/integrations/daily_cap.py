"""Instance-wide cap on the requests sent to one shared upstream quota (MapTiler, ORS, Overpass)
in a sliding 24 h window, so a few farmed accounts cannot use up the operator's quota. In memory
and per process: a restart (or the separate worker process) starts a fresh window. The per-user
limits stay as they are; this is the backstop behind them."""

import time
from collections import deque

DAY_SECONDS = 86400.0
# Retry-After for a reached cap: the window slides, so "try again in an hour" is honest.
DAILY_RETRY_AFTER = 3600


class DailyCap:
    def __init__(self, limit: int) -> None:
        self.limit = limit
        self._hits: deque[float] = deque()

    def take(self) -> bool:
        """Count one upstream request; False (not counted) once the window already holds `limit`."""
        now = time.monotonic()
        while self._hits and now - self._hits[0] > DAY_SECONDS:
            self._hits.popleft()
        if len(self._hits) >= self.limit:
            return False
        self._hits.append(now)
        return True


_shared: dict[str, DailyCap] = {}


def shared_cap(name: str, limit: int) -> DailyCap:
    """The process-wide cap called `name`; its limit follows the latest configured value."""
    cap = _shared.setdefault(name, DailyCap(limit))
    cap.limit = limit
    return cap
