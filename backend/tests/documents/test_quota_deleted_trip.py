"""Files of a deleted trip stop counting against the uploader's quota at once."""

from datetime import UTC, datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.documents.quota import storage_used
from rumbo.journal.models import JournalPhoto
from rumbo.trips.models import Day, Trip


async def test_quota_is_free_again_after_the_trip_is_deleted(db_session: AsyncSession) -> None:
    user = User(email="quota-del@example.com")
    trip = Trip(title="t", travel_style="road_trip")
    db_session.add_all([user, trip])
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0)
    db_session.add_all(
        [
            day,
            Booking(
                trip_id=trip.id,
                type="other",
                attachment_key="a",
                attachment_size=100,
                attachment_user_id=user.id,
            ),
        ]
    )
    await db_session.flush()
    db_session.add(
        JournalPhoto(
            day_id=day.id,
            uploader_user_id=user.id,
            storage_key="p",
            thumb_key="t",
            width=1,
            height=1,
            content_type="image/jpeg",
            size=40,
        )
    )
    await db_session.flush()
    assert await storage_used(db_session, user.id) == 140
    trip.deleted_at = datetime.now(UTC)
    await db_session.flush()
    assert await storage_used(db_session, user.id) == 0
