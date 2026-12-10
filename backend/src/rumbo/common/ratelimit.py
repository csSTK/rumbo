import time
from collections import deque

DEFAULT_MAX_KEYS = 50_000


class RateLimiter:
    """Sliding-window limiter, in memory (per process; enough for a single-instance deploy).

    Memory is bounded: expired keys are swept at most once per window, and at most
    `max_keys` keys are kept (the least recently used ones are dropped first).
    """

    def __init__(self, limit: int, window_seconds: float, max_keys: int = DEFAULT_MAX_KEYS) -> None:
        self._limit = limit
        self._window = window_seconds
        self._max_keys = max_keys
        # Insertion order == least to most recently used (keys move to the end on a hit).
        self._hits: dict[str, deque[float]] = {}
        self._last_sweep = time.monotonic()

    def _sweep(self, now: float) -> None:
        """Drop keys whose hits have all left the window."""
        self._last_sweep = now
        expired = [k for k, hits in self._hits.items() if not hits or now - hits[-1] > self._window]
        for key in expired:
            del self._hits[key]

    def allow(self, key: str) -> bool:
        """Record a hit for key; False if it is over the limit (the hit is then not counted)."""
        now = time.monotonic()
        if now - self._last_sweep > self._window:
            self._sweep(now)
        hits = self._hits.pop(key, None)
        if hits is None:
            hits = deque()
        self._hits[key] = hits  # re-insert at the most recently used end
        while hits and now - hits[0] > self._window:
            hits.popleft()
        allowed = len(hits) < self._limit
        if allowed:
            hits.append(now)
        while len(self._hits) > self._max_keys:
            del self._hits[next(iter(self._hits))]
        return allowed

    def remaining(self, key: str) -> int:
        """Hits still allowed for key in the current window; nothing is recorded."""
        hits = self._hits.get(key)
        if hits is None:
            return self._limit
        now = time.monotonic()
        return max(0, self._limit - sum(1 for h in hits if now - h <= self._window))

    def charge_many(self, key: str, count: int) -> list[float] | None:
        """Like allow_many, but returns the recorded hits (for `refund`); None if they don't fit."""
        if count > self.remaining(key):
            return None
        if count == 0:
            return []
        known = list(self._hits.get(key, ()))
        if not all(self.allow(key) for _ in range(count)):  # pragma: no cover - checked above
            return None
        recorded = list(self._hits[key])
        for stamp in known:
            if stamp in recorded:
                recorded.remove(stamp)
        return recorded

    def allow_many(self, key: str, count: int) -> bool:
        """Record `count` hits for key, all or none: False (nothing counted) if they don't fit."""
        return self.charge_many(key, count) is not None

    def refund(self, key: str, hits: list[float]) -> None:
        """Remove exactly the given hits (from `charge_many`) again; other hits stay."""
        recorded = self._hits.get(key)
        if recorded is None:
            return
        for stamp in hits:
            if stamp in recorded:
                recorded.remove(stamp)
