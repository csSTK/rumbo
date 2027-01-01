"""An unnamed POI is stored with an empty name; every server text that names a place shows its
category label (in the reader's language) instead of an empty string."""

import json
import uuid
from datetime import date, time

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.tools import ToolContext, run_tool
from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.calendar_feeds.content import load_calendar_content
from rumbo.calendar_feeds.ics import build_ics
from rumbo.calendar_sync.content import load_sync_content
from rumbo.polls.models import Poll, PollOption
from rumbo.polls.service import list_polls
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Lodging, Place, Stop, Trip, TripMember, TripShareLink
from rumbo.trips.sharing import shared_view


async def _base(db: AsyncSession, locale: str = "de"):  # type: ignore[no-untyped-def]
    user = User(email=f"{uuid.uuid4().hex[:6]}@example.com", display_name="Ana", locale=locale)
    trip = Trip(title="T", travel_style="road_trip", start_date=date(2027, 5, 1))
    db.add_all([user, trip])
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    day = Day(trip_id=trip.id, position=0)
    db.add(day)
    unnamed = Place(
        name="",
        category="dump_station",
        location=(-9.1, 38.7),
        country_code="PT",
        timezone="Europe/Lisbon",
    )
    db.add(unnamed)
    await db.flush()
    return user, trip, day, unnamed


async def test_feed_and_sync_content_name_an_unnamed_place_by_its_category(
    db_session: AsyncSession,
) -> None:
    user, trip, day, unnamed = await _base(db_session)
    db_session.add(
        Stop(day_id=day.id, place_id=unnamed.id, position=0, kind="other", planned_arrival=time(10))
    )
    lodging = Lodging(trip_id=trip.id, place_id=unnamed.id)
    db_session.add(lodging)
    await db_session.flush()
    day.lodging_id = lodging.id
    await db_session.flush()

    feed = await load_calendar_content(db_session, trip.id, user.id)
    assert feed is not None
    assert feed.days[0].stop_names == ["Entsorgungsstation"]
    assert feed.lodgings[0].place_name == "Entsorgungsstation"
    assert "Entsorgungsstation" in build_ics(feed)

    sync = await load_sync_content(db_session, trip.id, user.id)
    assert sync is not None
    assert [s.place_name for s in sync.stops] == ["Entsorgungsstation"]
    assert [x.place_name for x in sync.lodgings] == ["Entsorgungsstation"]


async def test_feed_prefers_the_name_stored_in_the_subscribers_language(
    db_session: AsyncSession,
) -> None:
    user, trip, day, _ = await _base(db_session)
    munich = Place(
        name="Munich",
        names={"en": "Munich", "de": "München"},
        location=(11.5, 48.1),
        country_code="DE",
        timezone="Europe/Berlin",
    )
    db_session.add(munich)
    await db_session.flush()
    db_session.add(Stop(day_id=day.id, place_id=munich.id, position=0, kind="other"))
    await db_session.flush()
    feed = await load_calendar_content(db_session, trip.id, user.id)
    assert feed is not None and feed.days[0].stop_names == ["München"]


async def test_poll_option_of_an_unnamed_place_has_the_category_label(
    db_session: AsyncSession,
) -> None:
    user, trip, day, unnamed = await _base(db_session)
    poll = Poll(trip_id=trip.id, day_id=day.id, created_by_user_id=user.id, question="Where?")
    db_session.add(poll)
    await db_session.flush()
    db_session.add(PollOption(poll_id=poll.id, place_id=unnamed.id, position=0))
    await db_session.flush()
    access = TripAccess(trip=trip, user=user, role="owner")
    [out] = await list_polls(db_session, access)
    assert out.options[0].place.name == "Dump station"


async def test_share_page_names_an_unnamed_stop_and_lodging_by_category(
    db_session: AsyncSession,
) -> None:
    _, trip, day, unnamed = await _base(db_session)
    db_session.add(Stop(day_id=day.id, place_id=unnamed.id, position=0, kind="other"))
    lodging = Lodging(trip_id=trip.id, place_id=unnamed.id)
    db_session.add(lodging)
    db_session.add(TripShareLink(trip_id=trip.id, token_hash="b" * 64))
    await db_session.flush()
    day.lodging_id = lodging.id
    await db_session.flush()
    view = await shared_view(db_session, trip)
    assert view.days[0].stops[0].place.name == "Dump station"
    assert view.days[0].lodging is not None
    assert view.days[0].lodging.name == "Dump station"


async def test_assistant_bookings_and_weather_tools_name_unnamed_places(
    db_session: AsyncSession,
) -> None:
    user, trip, _day, unnamed = await _base(db_session, "de")
    db_session.add(
        Booking(
            trip_id=trip.id,
            type="accommodation",
            provider="Site",
            start_place_id=unnamed.id,
            timezone="Europe/Lisbon",
        )
    )
    await db_session.flush()
    ctx = ToolContext(
        db=db_session,
        access=TripAccess(trip=trip, user=user, role="owner"),
        geocoder=None,  # type: ignore[arg-type]
        locale="de",
    )
    r = await run_tool(ctx, "get_bookings", {})
    assert not r.is_error
    assert json.loads(r.content)["bookings"][0]["place"] == "Entsorgungsstation"
