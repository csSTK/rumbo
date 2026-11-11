from rumbo.common.ttl_cache import TtlCache


def test_entries_expire_after_the_ttl() -> None:
    now = [0.0]
    cache: TtlCache[int] = TtlCache(10, 5, clock=lambda: now[0])
    cache.set("a", 1)
    now[0] = 9.9
    assert cache.get("a") == 1
    now[0] = 10.0
    assert cache.get("a") is None


def test_expired_entry_is_dropped_not_revived_by_a_later_clock() -> None:
    now = [0.0]
    cache: TtlCache[int] = TtlCache(10, 5, clock=lambda: now[0])
    cache.set("a", 1)
    now[0] = 10.0
    assert cache.get("a") is None
    now[0] = 0.0
    assert cache.get("a") is None


def test_set_again_restarts_the_ttl() -> None:
    now = [0.0]
    cache: TtlCache[int] = TtlCache(10, 5, clock=lambda: now[0])
    cache.set("a", 1)
    now[0] = 8.0
    cache.set("a", 2)
    now[0] = 15.0
    assert cache.get("a") == 2


def test_missing_key_is_none() -> None:
    cache: TtlCache[int] = TtlCache(10, 5)
    assert cache.get("nope") is None


def test_oldest_entries_are_evicted_beyond_the_bound() -> None:
    cache: TtlCache[int] = TtlCache(100, 2)
    cache.set("a", 1)
    cache.set("b", 2)
    cache.get("a")  # a is now the most recently used
    cache.set("c", 3)
    assert cache.get("b") is None
    assert cache.get("a") == 1 and cache.get("c") == 3


def test_size_bound_holds_under_many_writes() -> None:
    cache: TtlCache[int] = TtlCache(100, 3)
    for i in range(10):
        cache.set(i, i)
    assert [k for k in range(10) if cache.get(k) is not None] == [7, 8, 9]
