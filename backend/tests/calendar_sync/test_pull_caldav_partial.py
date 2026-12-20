"""A partial CalDAV answer never makes the pull treat existing events as deleted."""

from collections.abc import AsyncIterator

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import delete, text

from rumbo.calendar_sync.models import TripCalendarLink
from rumbo.integrations.calendar.caldav import CalDavProvider
from rumbo.trips.models import Place, Trip
from tests.calendar_sync.test_pull import D1, pull, row  # noqa: F401
from tests.calendar_sync.test_push import TITLE, Maker, World
from tests.integrations.calendar.caldav_server import PASSWORD, USER, public_resolver
from tests.integrations.calendar.test_caldav import CAL_URL, NEXTCLOUD_URL, nextcloud


@pytest.fixture(autouse=True)
async def _cleanup(maker: Maker) -> AsyncIterator[None]:
    yield
    async with maker() as s:
        await s.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        await s.execute(delete(Trip).where(Trip.title == TITLE))
        await s.execute(delete(Place).where(Place.name.like("inb-calpush-%")))
        await s.commit()


async def test_a_stop_is_not_set_to_pending_removal_after_a_partial_multiget_answer(
    maker: Maker,
) -> None:
    w = World(maker, "caldav")
    await w.setup()
    server = nextcloud()
    w.providers.calendar = CalDavProvider(  # type: ignore[assignment]
        NEXTCLOUD_URL,
        USER,
        SecretStr(PASSWORD),
        transport=httpx.MockTransport(server),
        resolver=public_resolver,
    )
    async with maker() as s:
        link = await s.get(TripCalendarLink, w.link_id)
        assert link is not None
        link.calendar_id = CAL_URL
        await s.commit()
    d1 = await w.day(1)
    stop = await w.stop(d1)
    await w.push()
    await pull(w)  # first listing stores the token
    stop_row = await row(w, stop.id)
    name = stop_row.remote_id.rsplit("/", 1)[-1]
    cal = server.calendars[0]
    n, ics = cal.events[name]
    cal.events[name] = (n + 1000, ics)  # someone touched it remotely...
    cal.ctag += 1
    server.href_status[name] = 500  # ...and the multiget for it fails
    await pull(w)
    await pull(w)
    assert (await row(w, stop.id)).state == "synced"
    server.omit.add(name)  # an omitted href is no deletion either
    cal.ctag += 1
    await pull(w)
    assert (await row(w, stop.id)).state == "synced"
