import uuid
from datetime import date

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.documents.models import DOCUMENT_KINDS, Document
from rumbo.trips.models import Trip


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Portugal", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    return trip


def _doc(user: User, **kwargs: object) -> Document:
    values: dict[str, object] = {
        "user_id": user.id,
        "kind": "passport",
        "title": "Passport",
        "storage_key": f"documents/{uuid.uuid4()}",
        "content_type": "application/pdf",
        "size": 1024,
    }
    values.update(kwargs)
    return Document(**values)


async def test_document_defaults_to_unlinked_without_expiry(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    doc = _doc(user)
    db_session.add(doc)
    await db_session.flush()
    assert doc.id is not None
    assert doc.trip_id is None
    assert doc.expires_on is None
    assert doc.created_at is not None and doc.updated_at is not None
    await db_session.refresh(doc)
    assert doc.reminders_sent == []


async def test_expiry_and_reminders_round_trip(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    doc = _doc(user, kind="visa", expires_on=date(2027, 3, 1), reminders_sent=[30, 7])
    db_session.add(doc)
    await db_session.flush()
    await db_session.refresh(doc)
    assert doc.expires_on == date(2027, 3, 1)
    assert doc.reminders_sent == [30, 7]


async def test_kind_accepts_each_listed_kind(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    for kind in DOCUMENT_KINDS:
        db_session.add(_doc(user, kind=kind))
    await db_session.flush()
    assert set(DOCUMENT_KINDS) == {"passport", "visa", "insurance", "id_card", "other"}


async def test_kind_rejects_unknown_kind(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_doc(user, kind="driving_licence"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_size_rejects_negative_values(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_doc(user, size=-1))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_storage_key_is_unique(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_doc(user, storage_key="documents/same"))
    await db_session.flush()
    db_session.add(_doc(user, storage_key="documents/same"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deleting_trip_keeps_document_and_unlinks_it(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    doc = _doc(user, trip_id=trip.id)
    db_session.add(doc)
    await db_session.flush()
    await db_session.execute(text("DELETE FROM trips WHERE id = :id"), {"id": trip.id})
    await db_session.refresh(doc)
    assert doc.trip_id is None


async def test_deleting_user_removes_documents(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_doc(user))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    assert (await db_session.execute(select(Document))).first() is None
