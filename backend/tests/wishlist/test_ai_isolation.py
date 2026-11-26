"""The wishlist is never sent to AI: no AI module imports it and the snapshots carry none of it."""

import ast
import uuid
from pathlib import Path

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.chat import build_context
from rumbo.auth.models import User
from rumbo.planner.draft import trip_snapshot
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Place, Trip, TripMember
from rumbo.wishlist.models import WishlistItem

SRC = Path(__file__).resolve().parents[2] / "src" / "rumbo"
AI_SOURCES = [
    *sorted((SRC / "planner").rglob("*.py")),
    *sorted((SRC / "assistant").rglob("*.py")),
    SRC / "checklist" / "suggestions.py",
    SRC / "checklist" / "prompts.py",
]


def _imports(path: Path) -> list[str]:
    names: list[str] = []
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.Import):
            names += [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            names.append(module)
            names += [f"{module}.{a.name}" for a in node.names]
    return names


@pytest.mark.parametrize("path", AI_SOURCES, ids=lambda p: str(p.relative_to(SRC)))
def test_ai_modules_do_not_import_wishlist(path: Path) -> None:
    assert [n for n in _imports(path) if n.startswith("rumbo.wishlist")] == []


async def test_planner_and_assistant_context_contain_no_wishlist_data(
    db_session: AsyncSession,
) -> None:
    trip = Trip(title="T", travel_style="city_trip")
    place = Place(
        name="WishlistOnlyPlaceName",
        location=(1.0, 2.0),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    user = User(email="a@example.com")
    db_session.add_all([trip, place, user])
    await db_session.flush()
    db_session.add(
        WishlistItem(trip_id=trip.id, place_id=place.id, position=0, note="WishlistOnlyNote")
    )
    await db_session.flush()
    dumped = repr(await trip_snapshot(db_session, trip))
    assert "WishlistOnly" not in dumped
    db_session.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db_session.flush()
    context = await build_context(db_session, TripAccess(trip=trip, user=user, role="owner"), None)
    assert "WishlistOnly" not in context
