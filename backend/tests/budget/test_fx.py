from collections.abc import AsyncIterator
from datetime import date, datetime
from decimal import Decimal

import pytest
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.budget.fx import (
    FxRateUnavailableError,
    UnknownCurrencyError,
    convert,
)
from rumbo.budget.models import FxFetch, FxRate
from rumbo.integrations.fx import DailyRates, FxFetchError

FRI = date(2026, 11, 6)
SUN = date(2026, 11, 8)
MON = date(2026, 11, 9)


class FakeSource:
    def __init__(
        self, result: DailyRates | Exception, history: list[DailyRates] | None = None
    ) -> None:
        self.result = result
        self.history = history
        self.calls = 0
        self.history_calls = 0

    async def fetch_history(self) -> list[DailyRates]:
        self.history_calls += 1
        if self.history is None:
            raise FxFetchError("no history")
        return self.history

    async def fetch_daily(self) -> DailyRates:
        self.calls += 1
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def _daily(day: date = FRI, **rates: str) -> DailyRates:
    return DailyRates(day, {k: Decimal(v) for k, v in rates.items()})


async def _seed(db: AsyncSession, day: date, **rates: str) -> None:
    for currency, rate in rates.items():
        db.add(FxRate(rate_date=day, currency=currency, rate=Decimal(rate)))
    await db.flush()


def _down() -> FakeSource:
    return FakeSource(FxFetchError("down"))


async def test_eur_to_eur_is_one_without_fetching(db_session: AsyncSession) -> None:
    source = _down()
    result = await convert(db_session, 1234, "EUR", "EUR", FRI, source=source, today=FRI)
    assert (result.amount_minor, result.rate) == (1234, Decimal(1))
    assert source.calls == 0


async def test_same_currency_is_identity(db_session: AsyncSession) -> None:
    source = _down()
    result = await convert(db_session, 999, "USD", "USD", FRI, source=source, today=FRI)
    assert (result.amount_minor, result.rate) == (999, Decimal(1))


async def test_converts_via_eur_in_both_directions(db_session: AsyncSession) -> None:
    await _seed(db_session, FRI, USD="1.25", GBP="0.80")
    down = await convert(db_session, 12500, "USD", "EUR", FRI, source=_down(), today=FRI)
    assert (down.amount_minor, down.rate) == (10000, Decimal("0.8"))
    up = await convert(db_session, 10000, "EUR", "USD", FRI, source=_down(), today=FRI)
    assert (up.amount_minor, up.rate) == (12500, Decimal("1.25"))
    cross = await convert(db_session, 12500, "USD", "GBP", FRI, source=_down(), today=FRI)
    assert (cross.amount_minor, cross.rate) == (8000, Decimal("0.64"))
    assert cross.rate_date == FRI


async def test_minor_unit_exponents_differ(db_session: AsyncSession) -> None:
    await _seed(db_session, FRI, USD="1.25", JPY="160", BHD="0.4")
    jpy = await convert(db_session, 1000, "EUR", "JPY", FRI, source=_down(), today=FRI)
    assert jpy.amount_minor == 1600  # 10.00 EUR -> 1600 JPY (exponent 0)
    back = await convert(db_session, 1600, "JPY", "EUR", FRI, source=_down(), today=FRI)
    assert back.amount_minor == 1000
    bhd = await convert(db_session, 10000, "USD", "BHD", FRI, source=_down(), today=FRI)
    assert bhd.amount_minor == 32000  # 100.00 USD -> 32.000 BHD (exponent 3)


async def test_rounds_half_up(db_session: AsyncSession) -> None:
    await _seed(db_session, FRI, USD="1.005")
    result = await convert(db_session, 100, "EUR", "USD", FRI, source=_down(), today=FRI)
    assert result.amount_minor == 101  # 100.5 rounds up (half-even would give 100)


async def test_rate_is_rounded_to_eight_places_but_amount_uses_exact_ratio(
    db_session: AsyncSession,
) -> None:
    await _seed(db_session, FRI, IDR="18000", JPY="160")
    result = await convert(db_session, 18_000_000, "IDR", "JPY", FRI, source=_down(), today=FRI)
    assert result.rate == Decimal("0.00888889")
    assert result.amount_minor == 1600  # 180000.00 IDR = 10 EUR = 1600 JPY (exact ratio)


async def test_weekend_uses_last_known_rate(db_session: AsyncSession) -> None:
    await _seed(db_session, FRI, USD="1.25")
    source = FakeSource(_daily(FRI, USD="1.25"))
    result = await convert(db_session, 12500, "USD", "EUR", SUN, source=source, today=SUN)
    assert result.amount_minor == 10000
    assert result.rate_date == FRI


async def test_uses_rate_on_or_before_the_date_not_later(db_session: AsyncSession) -> None:
    await _seed(db_session, FRI, USD="1.25")
    await _seed(db_session, MON, USD="2.5")
    result = await convert(db_session, 12500, "USD", "EUR", SUN, source=_down(), today=MON)
    assert result.amount_minor == 10000


async def test_fetches_when_todays_rate_is_missing_and_caches(db_session: AsyncSession) -> None:
    source = FakeSource(_daily(FRI, USD="1.25"))
    result = await convert(db_session, 12500, "USD", "EUR", FRI, source=source, today=FRI)
    assert result.amount_minor == 10000
    assert source.calls == 1
    rows = (await db_session.scalars(select(FxRate))).all()
    assert [(r.rate_date, r.currency, r.rate) for r in rows] == [(FRI, "USD", Decimal("1.25"))]
    await convert(db_session, 100, "USD", "EUR", FRI, source=source, today=FRI)
    assert source.calls == 1  # today's rate is cached


async def test_fetch_happens_at_most_once_per_day_when_no_new_rate(
    db_session: AsyncSession,
) -> None:
    source = FakeSource(_daily(FRI, USD="1.25"))  # weekend: ECB still serves Friday
    for _ in range(3):
        await convert(db_session, 100, "USD", "EUR", SUN, source=source, today=SUN)
    assert source.calls == 1
    await convert(db_session, 100, "USD", "EUR", MON, source=source, today=MON)
    assert source.calls == 2  # new day, new attempt


async def test_failed_fetch_is_throttled_too(db_session: AsyncSession) -> None:
    await _seed(db_session, FRI, USD="1.25")
    source = _down()
    for _ in range(3):
        await convert(db_session, 100, "USD", "EUR", MON, source=source, today=MON)
    assert source.calls == 1


@pytest.mark.parametrize(
    "failure",
    [FxFetchError("network"), RuntimeError("unexpected")],
)
async def test_fetch_failure_falls_back_to_last_known_rate(
    db_session: AsyncSession, failure: Exception
) -> None:
    await _seed(db_session, FRI, USD="1.25")
    result = await convert(
        db_session, 12500, "USD", "EUR", MON, source=FakeSource(failure), today=MON
    )
    assert result.amount_minor == 10000
    assert result.rate_date == FRI


async def test_no_rate_at_all_raises_unavailable(db_session: AsyncSession) -> None:
    with pytest.raises(FxRateUnavailableError) as info:
        await convert(db_session, 100, "USD", "EUR", FRI, source=_down(), today=FRI)
    assert info.value.status_code == 503
    assert info.value.code == "FX_RATE_UNAVAILABLE"


async def test_date_before_all_history_uses_earliest_known_rate(
    db_session: AsyncSession,
) -> None:
    await _seed(db_session, FRI, USD="1.25")
    result = await convert(
        db_session, 12500, "USD", "EUR", date(2020, 1, 1), source=_down(), today=FRI
    )
    assert (result.amount_minor, result.rate_date) == (10000, FRI)


async def test_empty_cache_is_seeded_from_history(db_session: AsyncSession) -> None:
    thu, wed = date(2026, 11, 5), date(2026, 11, 4)
    source = FakeSource(
        FxFetchError("unused"),
        [_daily(FRI, USD="1.25"), _daily(thu, USD="1.00"), _daily(wed, USD="2.00")],
    )
    result = await convert(db_session, 10000, "USD", "EUR", thu, source=source, today=FRI)
    assert (result.amount_minor, result.rate_date) == (10000, thu)
    assert (source.history_calls, source.calls) == (1, 0)  # history already holds today
    assert len((await db_session.scalars(select(FxRate))).all()) == 3


async def test_backdated_expense_backfills_history_once_a_day(db_session: AsyncSession) -> None:
    wed = date(2026, 11, 4)
    await _seed(db_session, FRI, USD="1.25")
    source = FakeSource(FxFetchError("unused"), [_daily(FRI, USD="1.25"), _daily(wed, USD="2.00")])
    result = await convert(db_session, 10000, "USD", "EUR", wed, source=source, today=FRI)
    assert (result.amount_minor, result.rate_date) == (5000, wed)
    old = date(2020, 1, 1)
    for _ in range(2):
        again = await convert(db_session, 10000, "USD", "EUR", old, source=source, today=FRI)
        assert again.rate_date == wed  # still older than history: earliest known rate
    assert source.history_calls == 1


async def test_history_failure_and_empty_cache_raises_unavailable(
    db_session: AsyncSession,
) -> None:
    with pytest.raises(FxRateUnavailableError):
        await convert(db_session, 100, "USD", "EUR", date(2020, 1, 1), source=_down(), today=FRI)


async def test_warns_about_published_currencies_without_exponent(
    db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    source = FakeSource(_daily(FRI, USD="1.25", XYZ="3"))
    with caplog.at_level("WARNING"):
        await convert(db_session, 100, "USD", "EUR", FRI, source=source, today=FRI)
    assert "XYZ" in caplog.text
    stored = {r.currency for r in (await db_session.scalars(select(FxRate))).all()}
    assert stored == {"USD"}


async def test_unknown_currency_raises_422(db_session: AsyncSession) -> None:
    await _seed(db_session, FRI, USD="1.25")
    for bad in ("XXX", "usd", "EURO", "ZZZ"):
        with pytest.raises(UnknownCurrencyError) as info:
            await convert(db_session, 100, bad, "EUR", FRI, source=_down(), today=FRI)
        assert info.value.status_code == 422
        assert info.value.code == "UNKNOWN_CURRENCY"
    with pytest.raises(UnknownCurrencyError):  # known code, but the ECB never published it
        await convert(db_session, 100, "EUR", "CAD", FRI, source=_down(), today=FRI)


async def test_store_error_does_not_abort_the_callers_transaction(
    db_session: AsyncSession,
) -> None:
    await _seed(db_session, FRI, USD="1.25")
    source = FakeSource(_daily(MON, USD="0"))  # rate > 0 check fails on insert
    result = await convert(db_session, 12500, "USD", "EUR", MON, source=source, today=MON)
    assert (result.amount_minor, result.rate_date) == (10000, FRI)
    assert source.calls == 1
    # the caller's session is still usable and kept its own uncommitted work
    assert len((await db_session.scalars(select(FxRate))).all()) == 1


async def test_fetch_retries_after_the_interval_when_ecb_has_not_published_yet(
    db_session: AsyncSession,
) -> None:
    await _seed(db_session, FRI, USD="1.25")
    source = FakeSource(_daily(FRI, USD="1.25"))  # Monday morning: still Friday's rate
    kwargs = {"source": source}
    morning = datetime(2026, 11, 9, 10, 0)
    await convert(db_session, 100, "USD", "EUR", MON, now=morning, **kwargs)
    await convert(db_session, 100, "USD", "EUR", MON, now=datetime(2026, 11, 9, 11, 30), **kwargs)
    assert source.calls == 1  # same interval: throttled
    source.result = _daily(MON, USD="2.5")  # published at ~16:00 CET
    result = await convert(
        db_session, 12500, "USD", "EUR", MON, now=datetime(2026, 11, 9, 16, 30), **kwargs
    )
    assert source.calls == 2
    assert (result.amount_minor, result.rate_date) == (5000, MON)
    await convert(db_session, 100, "USD", "EUR", MON, now=datetime(2026, 11, 9, 20, 0), **kwargs)
    assert source.calls == 2  # today's rate is cached now


@pytest.fixture
async def committed_engine(database_url: str) -> AsyncIterator[AsyncEngine]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    yield engine
    async with engine.begin() as conn:
        await conn.execute(delete(FxFetch))
        await conn.execute(delete(FxRate))
    await engine.dispose()


async def test_claim_is_committed_even_when_the_caller_rolls_back(
    committed_engine: AsyncEngine,
) -> None:
    source = _down()
    async with AsyncSession(committed_engine, expire_on_commit=False) as caller:
        with pytest.raises(FxRateUnavailableError):
            await convert(caller, 100, "USD", "EUR", MON, source=source, today=MON)
        await caller.rollback()  # the endpoint failed: its transaction is thrown away
    async with AsyncSession(committed_engine, expire_on_commit=False) as other:
        with pytest.raises(FxRateUnavailableError):
            await convert(other, 100, "USD", "EUR", MON, source=source, today=MON)
    assert source.calls == 1


async def test_fetched_rates_survive_a_caller_rollback(committed_engine: AsyncEngine) -> None:
    source = FakeSource(_daily(MON, USD="1.25"))
    async with AsyncSession(committed_engine, expire_on_commit=False) as caller:
        await convert(caller, 100, "USD", "EUR", MON, source=source, today=MON)
        await caller.rollback()
    async with AsyncSession(committed_engine) as check:
        assert len((await check.scalars(select(FxRate))).all()) == 1


@pytest.mark.parametrize("code", ["VND", "ARS", "RSD", "MAD", "AED"])
async def test_same_currency_without_an_ecb_rate_is_identity(
    db_session: AsyncSession, code: str
) -> None:
    source = _down()
    result = await convert(db_session, 120000, code, code, FRI, source=source, today=FRI)
    assert (result.amount_minor, result.rate, result.rate_date) == (120000, Decimal(1), None)
    assert source.calls == 0 and source.history_calls == 0


@pytest.mark.parametrize(("src", "dst"), [("VND", "EUR"), ("EUR", "VND"), ("RSD", "USD")])
async def test_foreign_currency_without_an_ecb_rate_stays_refused(
    db_session: AsyncSession, src: str, dst: str
) -> None:
    await _seed(db_session, FRI, USD="1.25")
    with pytest.raises(UnknownCurrencyError) as info:
        await convert(db_session, 100, src, dst, FRI, source=_down(), today=FRI)
    assert info.value.code == "UNKNOWN_CURRENCY"


async def test_unknown_code_is_refused_even_as_same_currency(db_session: AsyncSession) -> None:
    with pytest.raises(UnknownCurrencyError):
        await convert(db_session, 100, "XYZ", "XYZ", FRI, source=_down(), today=FRI)


def test_conversion_allow_list_exponents_equal_the_money_table() -> None:
    from rumbo.budget.fx import MINOR_UNIT_EXPONENTS
    from rumbo.common.money import currency_exponent

    assert {c: currency_exponent(c) for c in MINOR_UNIT_EXPONENTS} == MINOR_UNIT_EXPONENTS
