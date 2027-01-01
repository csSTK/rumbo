"""AI prompts and assistant read tools name an unnamed place by its category label in the
reader's language (never an empty string), and prefer the name stored in that language."""

import json
import uuid
from datetime import date

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.chat import build_context
from rumbo.assistant.tools import ToolContext, run_tool
from rumbo.auth.models import User
from rumbo.checklist.suggestions import _weather
from rumbo.integrations.weather.base import DailyForecast
from rumbo.planner.draft import load_destination, load_origin, load_stays
from rumbo.planner.fix import _snapshot
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Place, Stay, Stop, Trip, TripMember


async def _base(db: AsyncSession):  # type: ignore[no-untyped-def]
    user = User(email=f"{uuid.uuid4().hex[:6]}@example.com", display_name="Ana", locale="de")
    unnamed = Place(
        name="", category="fuel", location=(-9.1, 38.7), country_code="PT", timezone="UTC"
    )
    trip = Trip(title="T", travel_style="road_trip", start_date=date(2027, 5, 1))
    db.add_all([user, trip, unnamed])
    await db.flush()
    trip.destination_place_id = unnamed.id
    trip.origin_place_id = unnamed.id
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    day = Day(trip_id=trip.id, position=0)
    db.add(day)
    await db.flush()
    db.add(Stop(day_id=day.id, place_id=unnamed.id, position=0, kind="other"))
    await db.flush()
    return user, trip, day, unnamed


class _Weather:
    async def forecast(self, point, start, end):  # type: ignore[no-untyped-def]
        return [DailyForecast(start, 1, 20.0, 10.0, 0.0, 10, 10.0)]


async def test_prompt_loaders_pass_the_language(db_session: AsyncSession) -> None:
    _, trip, _, _ = await _base(db_session)
    dest = await load_destination(db_session, trip, "de")
    assert dest is not None and dest["name"] == "Tankstelle"
    origin = await load_origin(db_session, trip, "fr")
    assert origin is not None and origin["name"] == "Station-service"
    db_session.add(Stay(trip_id=trip.id, place_id=trip.destination_place_id, nights=2, position=0))
    await db_session.flush()
    stays = await load_stays(db_session, trip, "es")
    assert stays is not None and stays[0]["name"] == "Gasolinera"


async def test_prompt_uses_the_name_stored_in_the_language(db_session: AsyncSession) -> None:
    _, trip, _, _ = await _base(db_session)
    munich = Place(
        name="Munich", names={"de": "München"}, location=(11.5, 48.1), country_code="DE",
        timezone="Europe/Berlin",
    )  # fmt: skip
    db_session.add(munich)
    await db_session.flush()
    trip.destination_place_id = munich.id
    dest = await load_destination(db_session, trip, "de")
    assert dest is not None and dest["name"] == "München"
    dest = await load_destination(db_session, trip, "en")
    assert dest is not None and dest["name"] == "Munich"


async def test_chat_context_and_read_tools_use_the_users_language(
    db_session: AsyncSession,
) -> None:
    user, trip, day, unnamed = await _base(db_session)
    access = TripAccess(trip=trip, user=user, role="owner")
    context = await build_context(db_session, access, None, "de")
    assert "Destination: " in context and "Tankstelle" in context
    assert "Station" not in context.replace("Tankstelle", "")  # no English label
    ctx = ToolContext(
        db=db_session,
        access=access,
        geocoder=None,  # type: ignore[arg-type]
        locale="de",
    )
    r = await run_tool(ctx, "get_day", {"day_id": str(day.id)})
    assert not r.is_error
    assert json.loads(r.content)["stops"][0]["place"]["name"] == "Tankstelle"
    r = await run_tool(ctx, "get_trip", {})
    assert json.loads(r.content)["days"][0]["stops"] == ["Tankstelle"]


async def test_weather_summary_and_fix_snapshot_never_have_an_empty_place_name(
    db_session: AsyncSession,
) -> None:
    _, trip, _, unnamed = await _base(db_session)
    out = await _weather(trip, unnamed, _Weather(), date(2027, 5, 1), lang="de")
    assert out is not None and out["place"] == "Tankstelle"
    _, stops = await _snapshot(db_session, trip.id, "de")
    assert [s.name for s in stops] == ["Tankstelle"]
