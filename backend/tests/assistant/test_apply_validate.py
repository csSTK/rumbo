"""`apply._validate` for rename_day: the StaleProposal branch on its own.

The API tests cannot reach this branch alone: a rename of a missing day that gets past `_validate`
would still be refused by `update_day` at apply time (409 with rollback), so confirm answers the
same. These tests call `_validate` directly, so they fail when the check is removed."""

import uuid

import pytest
from sqlalchemy import select

from rumbo.assistant import apply
from rumbo.assistant.tools.proposals import RenameDay
from rumbo.auth.models import User
from rumbo.trips.access import get_trip_access
from tests.helpers.assistant import setup_chat


async def _validate_rename(db, tid: uuid.UUID, day_id: uuid.UUID) -> None:  # type: ignore[no-untyped-def]
    user = await db.scalar(select(User).where(User.email == "a@example.com"))
    access = await get_trip_access(db, user, tid)
    op = RenameDay(op="rename_day", day_id=day_id, title="Beach")
    await apply._validate(db, tid, [op], set(), user.id, access, [])


async def test_rename_of_a_missing_day_is_stale(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, tid, _, _, _, _, _, _ = await setup_chat(make_actor, db_session, ai=False)
    with pytest.raises(apply.StaleProposal):
        await _validate_rename(db_session, uuid.UUID(tid), uuid.uuid4())


async def test_rename_of_an_existing_day_passes_validation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, tid, d1, _, _, _, _, _ = await setup_chat(make_actor, db_session, ai=False)
    await _validate_rename(db_session, uuid.UUID(tid), uuid.UUID(d1["id"]))
