import pytest

from rumbo.common import ratelimit
from rumbo.common.ratelimit import RateLimiter


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    now = [1000.0]
    monkeypatch.setattr(ratelimit.time, "monotonic", lambda: now[0])
    return now


def test_limits_within_window_and_recovers(clock: list[float]) -> None:
    limiter = RateLimiter(2, 10)
    assert limiter.allow("a")
    assert limiter.allow("a")
    assert not limiter.allow("a")
    assert limiter.allow("b")
    clock[0] += 11
    assert limiter.allow("a")


def test_expired_keys_are_pruned(clock: list[float]) -> None:
    limiter = RateLimiter(5, 10)
    for i in range(1000):
        limiter.allow(f"user{i}@example.com")
    assert len(limiter._hits) == 1000
    clock[0] += 11
    limiter.allow("fresh")
    assert len(limiter._hits) == 1


def test_many_distinct_keys_stay_bounded(clock: list[float]) -> None:
    limiter = RateLimiter(5, 10, max_keys=100)
    for i in range(5000):
        clock[0] += 0.001
        limiter.allow(f"ip{i}")
        assert len(limiter._hits) <= 100


def test_cap_keeps_most_recent_keys(clock: list[float]) -> None:
    limiter = RateLimiter(1, 10, max_keys=3)
    for key in ("a", "b", "c", "d"):
        clock[0] += 1
        assert limiter.allow(key)
    assert not limiter.allow("d")
    assert len(limiter._hits) <= 3


def test_remaining_counts_down_without_recording() -> None:
    limiter = RateLimiter(3, 10)
    assert limiter.remaining("k") == 3
    assert limiter.remaining("k") == 3
    assert limiter.allow("k")
    assert limiter.remaining("k") == 2


def test_allow_many_is_all_or_nothing() -> None:
    limiter = RateLimiter(3, 10)
    assert limiter.allow("k")
    assert not limiter.allow_many("k", 3)
    assert limiter.remaining("k") == 2
    assert limiter.allow_many("k", 2)
    assert limiter.remaining("k") == 0


def test_refund_removes_only_the_hits_of_that_charge(clock: list[float]) -> None:
    limiter = RateLimiter(10, 10)
    first = limiter.charge_many("k", 3)
    clock[0] += 1
    second = limiter.charge_many("k", 2)
    assert first is not None and second is not None
    assert limiter.remaining("k") == 5
    limiter.refund("k", first)
    assert limiter.remaining("k") == 8
    limiter.refund("k", first)  # a second refund of the same hits changes nothing
    assert limiter.remaining("k") == 8
    limiter.refund("k", second)
    assert limiter.remaining("k") == 10


def test_charge_many_refuses_without_recording() -> None:
    limiter = RateLimiter(2, 10)
    assert limiter.charge_many("k", 3) is None
    assert limiter.remaining("k") == 2


def test_charge_many_of_zero_records_nothing() -> None:
    limiter = RateLimiter(2, 10)
    assert limiter.charge_many("k", 0) == []
    assert limiter.remaining("k") == 2
