"""The sync warning labels the columns a client writes from a list in the frontend
(`syncLabels.ts`): a new writable column must be added there."""

import re
from pathlib import Path

import pytest
from pydantic import BaseModel

from rumbo.bookings.schemas import BookingUpdate
from rumbo.budget.schemas import ExpenseUpdate, SettlementCreate
from rumbo.checklist.schemas import ChecklistItemUpdate
from rumbo.sync.schemas import LodgingWrite
from rumbo.trips.itinerary_schemas import DayUpdate, StayUpdate, StopUpdate
from rumbo.trips.schemas import TripUpdate
from rumbo.wishlist.schemas import WishlistItemCreate

SYNC_LABELS = Path(__file__).parents[3] / "frontend/src/shared/offline/syncLabels.ts"

SCHEMAS: dict[str, type[BaseModel]] = {
    "trips": TripUpdate,
    "days": DayUpdate,
    "stays": StayUpdate,
    "lodgings": LodgingWrite,
    "stops": StopUpdate,
    "bookings": BookingUpdate,
    "expenses": ExpenseUpdate,
    "settlements": SettlementCreate,
    "checklist_items": ChecklistItemUpdate,
    "wishlist_items": WishlistItemCreate,
}


@pytest.mark.parametrize("table", SCHEMAS)
def test_frontend_lists_every_client_writable_column(table: str) -> None:
    block = SYNC_LABELS.read_text().split("CLIENT_WRITABLE_COLUMNS", 1)[1]
    listed = re.search(rf"^  {table}: \[(.*?)\]", block, re.MULTILINE | re.DOTALL)
    assert listed is not None
    missing = set(SCHEMAS[table].model_fields) - set(re.findall(r"'(\w+)'", listed[1])) - {"id"}
    assert not missing
