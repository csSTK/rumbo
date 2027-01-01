"""The extraction job's per-row timeout, run budget and per-user fairness (rumbo-vsk.109).

No test depends on wall-clock speed: only a hanging row has its timeout moved to "now", and the
run budget and backoff read a fake monotonic clock."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from datetime import timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from sqlalchemy import text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings import extraction
from rumbo.bookings.inbound import mail_context
from rumbo.bookings.models import InboundEmail
from rumbo.common.crypto import get_cipher
from rumbo.common.storage import FileStorage
from rumbo.config import Settings
from rumbo.jobs import booking_extraction
from tests.bookings.conftest import PDF, make_inbox_user
from tests.bookings.extraction_helpers import (
    NOW,
    answer,
    get_row,
    give_key,
    hotel,
    mail,
    put_mail,
    run,
)
from tests.helpers.llm import DraftClient

pytestmark = pytest.mark.usefixtures("cleanup_trips")

# Only a guard against a hang: the run's own timeout is what should end it.
HANG_GUARD = 30
MINUTE = 60.0


class Timers:
    """The run timeouts extraction opened; `expire` ends the current one, as if it had run out."""

    def __init__(self) -> None:
        self.delays: list[float | None] = []
        self._current: asyncio.Timeout | None = None

    def open(self, delay: float | None) -> asyncio.Timeout:
        self.delays.append(delay)
        self._current = asyncio.timeout(delay)
        return self._current

    def expire(self, after: float = 0.0) -> None:
        timer = self._current
        if timer is not None and timer.when() is not None:  # a run without a limit just hangs
            timer.reschedule(asyncio.get_running_loop().time() + after)


class Clock:
    def __init__(self) -> None:
        self.seconds = 0.0

    def __call__(self) -> float:
        return self.seconds


class HangingClient(DraftClient):
    """Never answers a request that contains `HANG` (or any with `hang_all`); answers every other
    one. Each call takes `takes` (healthy) or `hang_takes` (hanging) fake seconds."""

    def __init__(self, timers: Timers, clock: Clock) -> None:
        super().__init__()
        self.timers = timers
        self.clock = clock
        self.hang_all = False
        self.takes = 0.0
        self.hang_takes = 0.0

    async def _stream(self, request: Any) -> AsyncIterator[Any]:
        if self.hang_all or "HANG" in str(request.messages):
            self.requests.append(request)
            self.clock.seconds += self.hang_takes
            self.timers.expire()
            await asyncio.Event().wait()
        self.clock.seconds += self.takes
        async for event in super()._stream(request):
            yield event


@pytest.fixture(autouse=True)
def _nobody_served_yet(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(booking_extraction, "_last_started", {}, raising=False)


@pytest.fixture
def timers(monkeypatch: pytest.MonkeyPatch) -> Timers:
    spy = Timers()
    monkeypatch.setattr(extraction, "asyncio", SimpleNamespace(timeout=spy.open))
    return spy


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    fake = Clock()
    monkeypatch.setattr(extraction, "monotonic", fake, raising=False)
    monkeypatch.setattr(booking_extraction, "monotonic", fake, raising=False)
    return fake


@pytest.fixture
def llm(monkeypatch: pytest.MonkeyPatch, timers: Timers, clock: Clock) -> DraftClient:
    client = HangingClient(timers, clock)
    client.repeat = answer(hotel())
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", lambda provider, **kw: client)
    return client


async def other_user(maker: async_sessionmaker[AsyncSession]) -> User:
    u = await make_inbox_user(maker)
    await give_key(maker, u)
    return u


async def put(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage, user: User, marker: str
) -> uuid.UUID:
    raw = mail(user, f"Your reservation {marker} is confirmed.")
    return await put_mail(maker, storage, user, raw)


async def guarded_run(maker: async_sessionmaker[AsyncSession], now: Any = NOW) -> int:
    return await asyncio.wait_for(run(maker, now), HANG_GUARD)


async def backdate(
    maker: async_sessionmaker[AsyncSession], row_id: uuid.UUID, **values: Any
) -> None:
    async with maker() as s:
        await s.execute(update(InboundEmail).where(InboundEmail.id == row_id).values(**values))
        await s.commit()


async def test_hanging_llm_of_one_user_is_rescheduled_and_others_are_extracted_in_the_same_run(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    timers: Timers,
) -> None:
    slow = await put(maker, storage, user, "HANG")
    fast = await put(maker, storage, await other_user(maker), "ok")

    assert await guarded_run(maker) == 2

    row = await get_row(maker, slow)
    assert (row.status, row.extraction_attempts) == ("pending", 1)
    assert row.next_attempt_at == NOW + extraction.BACKOFF
    assert (await get_row(maker, fast)).status == "needs_review"
    # A mail gets as long as a file: it can carry several PDFs and a second call.
    assert timers.delays == [extraction.FILE_RUN_TIMEOUT.total_seconds()] * 2


async def test_job_run_that_times_out_every_time_ends_failed(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
) -> None:
    slow = await put(maker, storage, user, "HANG")

    now = NOW
    for _ in range(extraction.MAX_ATTEMPTS):
        assert await guarded_run(maker, now) == 1
        now += timedelta(hours=2)

    row = await get_row(maker, slow)
    assert (row.status, row.error) == ("failed", "ai_provider_error")
    assert await guarded_run(maker, now) == 0


async def test_timeout_during_a_database_statement_reschedules_the_row_and_the_run_goes_on(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    timers: Timers,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0
    real = extraction.upsert_places

    async def slow_once(db: AsyncSession, places: Any, lang: Any = None) -> Any:
        nonlocal calls
        calls += 1
        if calls == 1:
            timers.expire(after=0.3)  # while the statement below is running
            await db.execute(text("select pg_sleep(20)"))
        return await real(db, places, lang)

    monkeypatch.setattr(extraction, "upsert_places", slow_once)
    first = await put(maker, storage, user, "first")
    second = await put(maker, storage, user, "second")

    assert await guarded_run(maker) == 2

    row = await get_row(maker, first)
    assert (row.status, row.extraction_attempts) == ("pending", 1)
    assert (await get_row(maker, second)).status == "needs_review"


async def test_lost_file_row_picked_up_by_the_job_is_cut_off_by_the_timeout(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    llm: HangingClient,
) -> None:
    llm.hang_all = True
    row_id = uuid.uuid4()
    key = await storage.put_with(lambda k: get_cipher().encrypt_bytes(PDF, mail_context(row_id, k)))
    async with maker() as s:
        s.add(
            InboundEmail(
                id=row_id,
                user_id=user.id,
                message_id=f"file:{row_id}",
                received_at=NOW,
                raw_object_key=key,
                kind="file",
                file_name="ticket.pdf",
            )
        )
        await s.commit()

    assert await guarded_run(maker) == 1

    row = await get_row(maker, row_id)
    assert (row.status, row.extraction_attempts) == ("pending", 1)


async def test_no_row_is_started_after_the_run_budget_and_the_rest_stays_due(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    llm: HangingClient,
) -> None:
    llm.takes = 3 * MINUTE
    users = [user, await other_user(maker), await other_user(maker)]
    ids = [await put(maker, storage, u, f"mail-{i}") for i, u in enumerate(users)]

    assert await guarded_run(maker) == 2

    left = await get_row(maker, ids[2])
    assert (left.status, left.extraction_attempts, left.next_attempt_at) == ("pending", 0, None)
    assert await guarded_run(maker, NOW + timedelta(minutes=7)) == 1
    assert (await get_row(maker, ids[2])).status == "needs_review"


async def test_backoff_counts_from_the_failure_not_from_the_start_of_the_run(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    llm: HangingClient,
) -> None:
    llm.takes, llm.hang_takes = 3 * MINUTE, 4 * MINUTE
    await put(maker, storage, user, "ok")
    slow = await put(maker, storage, await other_user(maker), "HANG")

    await guarded_run(maker)

    row = await get_row(maker, slow)
    assert row.next_attempt_at == NOW + timedelta(minutes=7) + extraction.BACKOFF


async def test_one_users_backlog_takes_only_the_places_nobody_else_needs(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    llm: HangingClient,
) -> None:
    mine = [
        await put(maker, storage, user, f"backlog-{i}")
        for i in range(booking_extraction.MAX_PER_RUN)
    ]
    theirs = await put(maker, storage, await other_user(maker), "latecomer")

    assert await guarded_run(maker) == booking_extraction.MAX_PER_RUN

    assert (await get_row(maker, theirs)).status == "needs_review"
    done = [(await get_row(maker, i)).status for i in mine].count("needs_review")
    assert done == booking_extraction.MAX_PER_RUN - 1
    # Every user's first row comes before anyone's second.
    assert "latecomer" in str(llm.requests[1].messages)


async def test_several_slow_users_with_older_backlogs_do_not_keep_a_new_mail_waiting(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    llm: HangingClient,
) -> None:
    llm.hang_takes = 4 * MINUTE
    for slow_user in (user, await other_user(maker)):
        for i in range(3):
            await put(maker, storage, slow_user, f"HANG-{i}")
    theirs = await put(maker, storage, await other_user(maker), "latecomer")

    assert await guarded_run(maker) == 2  # the budget is used up by the two slow first rows
    await guarded_run(maker, NOW + timedelta(minutes=9))

    assert (await get_row(maker, theirs)).status == "needs_review"


async def test_slow_but_successful_users_with_older_backlogs_do_not_starve_a_new_mail(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    llm: HangingClient,
) -> None:
    llm.takes = 3 * MINUTE
    for slow_user in (user, await other_user(maker)):
        for i in range(3):
            await put(maker, storage, slow_user, f"slow-{i}")
    theirs = await put(maker, storage, await other_user(maker), "latecomer")

    assert await guarded_run(maker) == 2
    await guarded_run(maker, NOW + timedelta(minutes=7))

    assert (await get_row(maker, theirs)).status == "needs_review"


async def test_more_users_with_older_backlogs_than_a_batch_holds_do_not_starve_a_new_mail(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
) -> None:
    users = [user]
    for _ in range(booking_extraction.MAX_PER_RUN):
        users.append(await other_user(maker))
    for backlog_user in users:
        for i in range(3):
            await put(maker, storage, backlog_user, f"backlog-{i}")
    theirs = await put(maker, storage, await other_user(maker), "latecomer")

    assert await guarded_run(maker) == booking_extraction.MAX_PER_RUN
    await guarded_run(maker, NOW + timedelta(minutes=1))

    assert (await get_row(maker, theirs)).status == "needs_review"


async def test_an_old_sender_date_does_not_jump_the_queue(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(booking_extraction, "MAX_PER_RUN", 1)
    earlier = await put(maker, storage, user, "earlier")
    backdated = await put(maker, storage, await other_user(maker), "backdated")
    await backdate(maker, backdated, received_at=NOW - timedelta(days=900))

    await guarded_run(maker)

    assert (await get_row(maker, earlier)).status == "needs_review"
    assert (await get_row(maker, backdated)).status == "pending"


async def test_daily_limit_age_counts_from_storing_not_from_the_sender_date(
    env: Settings,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    limited = env.model_copy(update={"ai_daily_limit_extractions": 0})
    monkeypatch.setattr("rumbo.jobs.booking_extraction.get_settings", lambda: limited)
    row_id = await put(maker, storage, user, "old-date")
    await backdate(maker, row_id, received_at=NOW - timedelta(days=30), created_at=NOW)

    await guarded_run(maker)

    row = await get_row(maker, row_id)
    assert (row.status, row.error) == ("pending", None)
    await guarded_run(maker, NOW + timedelta(days=3))
    assert (await get_row(maker, row_id)).error == "ai_daily_limit"
