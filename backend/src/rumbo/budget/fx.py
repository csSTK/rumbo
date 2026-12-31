"""Currency conversion on ECB daily reference rates, cached in `fx_rates`.

Rates are units of a currency per 1 EUR; cross rates go through EUR. A date without a published
rate (weekend, holiday, offline) uses the latest rate on or before it; a date older than
everything cached uses the earliest known rate. Rates are fetched lazily: the daily feed when the
cache holds nothing for `today` yet, the 90-day history when the cache is empty or `on_date` is
older than its earliest rate. Each kind is tried at most once per 6-hour slot of the server-local
day (recorded in `fx_fetches` as `kind:slot` and committed in its own session at once, failures
included), so the ECB's ~16:00 CET publication is picked up the same day. Claims and stores never
share the caller's transaction (a caller rollback keeps them; a store error cannot abort it).
A failed fetch never raises; cached rates are used, and only when the cache is still empty is
`FxRateUnavailableError` (503) raised.

Rounding: amounts are converted exactly, then rounded half up (0.5 minor units away from zero) to
the target currency's minor unit. The returned `rate` is the major-unit rate rounded half even to
8 places (the precision of `expenses.fx_rate`); the amount uses the unrounded ratio.
"""

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import date, datetime, time
from decimal import ROUND_HALF_EVEN, ROUND_HALF_UP, Decimal

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.budget.models import FxFetch, FxRate
from rumbo.common.currency import ISO_4217_ACTIVE_CODES
from rumbo.common.db import get_sessionmaker
from rumbo.common.errors import CodedHTTPException
from rumbo.common.money import currency_exponent
from rumbo.integrations.fx import DailyRates, EcbClient, RateSource

logger = logging.getLogger(__name__)

BASE_CURRENCY = "EUR"
_RATE_PLACES = Decimal("1e-8")
RETRY_HOURS = 6  # a failed or pre-publication fetch is retried after this many hours

# The currencies a conversion between two different currencies can use: EUR and every currency the
# ECB publishes (plus a few 3-digit ones without a stored rate). Only an allow-list: exponents come
# from `common.money`, and a test keeps the values equal to it. BGN left the active list when
# Bulgaria adopted the euro (2026-01-01); the entry stays for historic rows, new input is validated
# by CurrencyCode (which rejects BGN) and the ECB no longer publishes its rate. The frontend list
# of currencies the expense form can convert (`shared/rateCurrencies.ts`) is this table minus BGN,
# checked by a test.
MINOR_UNIT_EXPONENTS: dict[str, int] = {
    "EUR": 2,
    "AUD": 2,
    "BGN": 2,
    "BRL": 2,
    "CAD": 2,
    "CHF": 2,
    "CNY": 2,
    "CZK": 2,
    "DKK": 2,
    "GBP": 2,
    "HKD": 2,
    "HUF": 2,
    "IDR": 2,
    "ILS": 2,
    "INR": 2,
    "ISK": 0,
    "JPY": 0,
    "KRW": 0,
    "MXN": 2,
    "MYR": 2,
    "NOK": 2,
    "NZD": 2,
    "PHP": 2,
    "PLN": 2,
    "RON": 2,
    "SEK": 2,
    "SGD": 2,
    "THB": 2,
    "TRY": 2,
    "USD": 2,
    "ZAR": 2,
    "BHD": 3,
    "JOD": 3,
    "KWD": 3,
    "OMR": 3,
    "TND": 3,
}


class FxError(CodedHTTPException):
    """HTTP error with its own machine-readable code."""


class UnknownCurrencyError(FxError):
    def __init__(self, currency: str) -> None:
        super().__init__(422, "UNKNOWN_CURRENCY", f"Unsupported currency: {currency}")


class FxRateUnavailableError(FxError):
    def __init__(self) -> None:
        super().__init__(
            503, "FX_RATE_UNAVAILABLE", "No exchange rate available yet. Try again later."
        )


@dataclass(frozen=True)
class Conversion:
    amount_minor: int
    rate: Decimal  # major units of `to` per 1 major unit of `from`, 8 places
    rate_date: date | None  # publication date of the (older) rate used; None for identity


def get_rate_source() -> RateSource:
    return EcbClient()


@asynccontextmanager
async def _own_session(session: AsyncSession) -> AsyncIterator[AsyncSession]:
    """A short session of its own on the caller's engine (a savepoint on the caller's connection
    when that is a test connection), so claims and stores commit independently of the caller's
    transaction."""
    bind = session.bind
    if bind is None:
        async with get_sessionmaker()() as own:
            yield own
        return
    async with AsyncSession(
        bind=bind, expire_on_commit=False, join_transaction_mode="create_savepoint"
    ) as own:
        yield own


async def _claim(session: AsyncSession, kind: str, now: datetime) -> bool:
    """Record this retry interval's attempt of `kind`, committed at once; False when one was
    already made in the interval (the throttle). The kind carries the interval slot."""
    slot_kind = f"{kind}:{now.hour // RETRY_HOURS}"
    async with _own_session(session) as own:
        claimed = await own.scalar(
            insert(FxFetch)
            .values(fetch_date=now.date(), kind=slot_kind)
            .on_conflict_do_nothing()
            .returning(FxFetch.fetch_date)
        )
        await own.commit()
    return claimed is not None


async def _store(session: AsyncSession, days: list[DailyRates]) -> None:
    skipped = {c for d in days for c in d.rates if c not in MINOR_UNIT_EXPONENTS}
    if skipped:
        logger.warning(
            "ECB publishes currencies without a minor-unit exponent: %s", sorted(skipped)
        )
    rows = [
        {"rate_date": d.rate_date, "currency": c, "rate": r}
        for d in days
        for c, r in d.rates.items()
        if c in MINOR_UNIT_EXPONENTS and c != BASE_CURRENCY
    ]
    async with _own_session(session) as own:
        for i in range(0, len(rows), 2000):
            await own.execute(insert(FxRate).values(rows[i : i + 2000]).on_conflict_do_nothing())
        await own.commit()


async def _refresh_if_due(
    session: AsyncSession, source: RateSource, now: datetime, on_date: date
) -> None:
    """Lazy fetches, each at most once per retry interval; the claim, the HTTP call and the store
    run outside the caller's transaction, and any failure just leaves the cache as it is."""
    today = now.date()
    earliest = await session.scalar(select(func.min(FxRate.rate_date)))
    if (earliest is None or on_date < earliest) and await _claim(session, "history", now):
        try:
            await _store(session, await source.fetch_history())
        except Exception:  # noqa: BLE001  (any failure falls back to the cached rates)
            logger.warning("ECB history fetch failed; using cached rates", exc_info=True)
    latest = await session.scalar(select(func.max(FxRate.rate_date)))
    if (latest is None or latest < today) and await _claim(session, "daily", now):
        try:
            await _store(session, [await source.fetch_daily()])
        except Exception:  # noqa: BLE001
            logger.warning("ECB rate fetch failed; using cached rates", exc_info=True)


async def _rate_per_eur(
    session: AsyncSession, currency: str, on_date: date
) -> tuple[Decimal, date | None]:
    if currency == BASE_CURRENCY:
        return Decimal(1), None
    base = select(FxRate.rate, FxRate.rate_date).where(FxRate.currency == currency)
    row = (
        await session.execute(
            base.where(FxRate.rate_date <= on_date).order_by(FxRate.rate_date.desc()).limit(1)
        )
    ).first()
    if row is None:  # older than all history: the earliest known rate is the best estimate
        row = (await session.execute(base.order_by(FxRate.rate_date).limit(1))).first()
    if row is not None:
        return row.rate, row.rate_date
    if await session.scalar(select(FxRate.currency).limit(1)) is not None:
        raise UnknownCurrencyError(currency)  # the ECB does not publish this one
    raise FxRateUnavailableError


async def convert(
    session: AsyncSession,
    amount_minor: int,
    from_currency: str,
    to_currency: str,
    on_date: date,
    *,
    source: RateSource | None = None,
    today: date | None = None,
    now: datetime | None = None,
) -> Conversion:
    if from_currency == to_currency and from_currency in ISO_4217_ACTIVE_CODES:
        # The same currency needs no rate: every currency Settings accept works, ECB or not.
        return Conversion(amount_minor, Decimal(1), None)
    for currency in (from_currency, to_currency):
        if currency not in MINOR_UNIT_EXPONENTS:
            raise UnknownCurrencyError(currency)
    if from_currency == to_currency:  # BGN: historic rows only
        return Conversion(amount_minor, Decimal(1), None)

    if now is None:  # a given `today` without a clock pins the first retry interval of that day
        now = datetime.now() if today is None else datetime.combine(today, time.min)
    await _refresh_if_due(session, source or get_rate_source(), now, on_date)
    from_rate, from_date = await _rate_per_eur(session, from_currency, on_date)
    to_rate, to_date = await _rate_per_eur(session, to_currency, on_date)

    ratio = to_rate / from_rate
    exponent_shift = currency_exponent(to_currency) - currency_exponent(from_currency)
    converted = (Decimal(amount_minor) * ratio).scaleb(exponent_shift)
    dates = [d for d in (from_date, to_date) if d is not None]
    return Conversion(
        amount_minor=int(converted.quantize(Decimal(1), rounding=ROUND_HALF_UP)),
        rate=ratio.quantize(_RATE_PLACES, rounding=ROUND_HALF_EVEN),
        rate_date=min(dates),
    )
