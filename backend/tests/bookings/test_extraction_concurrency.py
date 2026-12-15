"""Two concurrent extractions of one pending email keep one result and one notification.

Both runs contend for the row; the pending-guarded `_write` (rowcount) lets only the first
committer write the result and queue the `booking_imported` notification. The fake LLM waits on a
barrier until both runs are inside the model call, so neither can finish before the other started.
"""

import asyncio
from collections.abc import AsyncIterator
from datetime import date
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings import extraction
from rumbo.bookings.models import InboundEmail
from rumbo.common.storage import FileStorage
from rumbo.config import Settings
from rumbo.notifications.models import Notification
from tests.bookings.test_extraction import (  # noqa: F401  (fixtures)
    NOW,
    FakeGeocoder,
    _cleanup_trips,
    add_trip,
    answer,
    env,
    geo,
    get_row,
    hotel,
    llm,
    mail,
    put_mail,
    user,
)
from tests.helpers.llm import DraftClient


class BarrierClient(DraftClient):
    """Every call waits until `parties` calls are in flight, then answers from the script."""

    def __init__(self, parties: int) -> None:
        super().__init__()
        self.barrier = asyncio.Barrier(parties)

    async def _stream(self, request: Any) -> AsyncIterator[Any]:
        await asyncio.wait_for(self.barrier.wait(), 10)
        async for event in super()._stream(request):
            yield event


async def test_concurrent_extraction_of_one_email_creates_one_notification(
    env: Settings,  # noqa: F811
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    user: User,  # noqa: F811
    geo: FakeGeocoder,  # noqa: F811
    monkeypatch: Any,
) -> None:
    client = BarrierClient(2)
    client.repeat = answer(hotel())
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", lambda provider, **kw: client)
    await add_trip(maker, user, date(2026, 12, 1), date(2026, 12, 10))
    rid = await put_mail(maker, storage, user, mail(user))

    results = await asyncio.gather(
        *(extraction.extract_email(maker, storage, env, geo, rid, NOW) for _ in range(2))
    )

    assert len(client.requests) == 2  # both runs really overlapped inside the model call
    assert sorted(results) == ["needs_review", "needs_review"]
    assert (await get_row(maker, rid)).status == "needs_review"
    async with maker() as s:
        notified = await s.scalar(
            select(func.count())
            .select_from(Notification)
            .where(Notification.user_id == user.id, Notification.kind == "booking_imported")
        )
        emails = await s.scalar(
            select(func.count()).select_from(InboundEmail).where(InboundEmail.user_id == user.id)
        )
    assert notified == 1
    assert emails == 1
