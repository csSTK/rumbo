"""Shared helpers of the booking extraction tests (fixtures live in conftest.py)."""

import json
import uuid
from datetime import UTC, date, datetime
from email.message import EmailMessage
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.schemas import ProviderConfigIn
from rumbo.auth.models import User
from rumbo.bookings.inbound import ingest_raw_email
from rumbo.bookings.models import InboundEmail
from rumbo.common.storage import FileStorage
from rumbo.integrations.geocoding.base import GeocodedPlace, GeocodingError
from rumbo.jobs.booking_extraction import extract_pending_emails
from rumbo.trips.models import Trip, TripMember
from tests.helpers.llm import reply

NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)
ADDRESS = "trips@example.com"
KEY = "sk-ant-api03-SECRETSECRETSECRETSECRETSECRETSECRET-a1b2"


class FakeGeocoder:
    def __init__(self) -> None:
        self.queries: list[str] = []
        self.langs: list[str | None] = []
        self.fail = False
        self.zones: dict[str, str | None] = {}  # query text -> zone; others are in Lisbon
        self.category: str | None = "aerodrome"  # so that flights take the result

    async def search(
        self,
        query: str,
        near: tuple[float, float] | None = None,
        bbox: tuple[float, float, float, float] | None = None,
        scope: str | None = None,
        lang: str | None = None,
    ) -> list[GeocodedPlace]:
        self.queries.append(query)
        self.langs.append(lang)
        if self.fail:
            raise GeocodingError("down")
        if "nowhere" in query.lower():
            return []
        name = query.split(",")[0]
        zone = next((z for key, z in self.zones.items() if key in query), "Europe/Lisbon")
        return [
            GeocodedPlace(
                name=name,
                longitude=-9.1,
                latitude=38.7,
                address=None,
                country_code="PT",
                timezone=zone,
                category=self.category,
                external_ref=f"fake:{uuid.uuid4().hex}",
            )
        ]


async def give_key(maker: async_sessionmaker[AsyncSession], user: User) -> None:
    async with maker() as s:
        await ai_service.save_config(s, user.id, "anthropic", ProviderConfigIn(api_key=KEY))


def mail(
    user: User,
    body: str = "Your reservation at Hotel Sol is confirmed.",
    *,
    subject: str = "Booking confirmation",
    message_id: str | None = None,
    html: str | None = None,
    headers: dict[str, str] | None = None,
    pdf: bytes | None = None,
) -> bytes:
    msg = EmailMessage()
    msg["To"] = f"Trips <trips+{user.inbox_token}@example.com>"
    msg["From"] = "Hotel Sol <noreply@hotelsol.example>"
    msg["Subject"] = subject
    msg["Date"] = "Mon, 09 Nov 2026 10:00:00 +0000"
    msg["Message-ID"] = message_id or f"<{uuid.uuid4().hex}@mail.example>"
    for k, v in (headers or {}).items():
        msg[k] = v
    if body:
        msg.set_content(body)
        if html:
            msg.add_alternative(html, subtype="html")
    elif html:
        msg.set_content(html, subtype="html")
    if pdf is not None:
        if not body and not html:
            msg.set_content("")
        msg.add_attachment(pdf, maintype="application", subtype="pdf", filename="ticket.pdf")
    return bytes(msg)


async def put_mail(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage, user: User, raw: bytes
) -> uuid.UUID:
    outcome = await ingest_raw_email(maker, storage, raw, imap_address=ADDRESS, now=NOW)
    assert outcome.value == "stored"
    async with maker() as s:
        return (
            await s.scalars(
                select(InboundEmail.id)
                .where(InboundEmail.user_id == user.id)
                .order_by(InboundEmail.created_at.desc())
            )
        ).first()  # type: ignore[return-value]


async def run(maker: async_sessionmaker[AsyncSession], now: datetime = NOW) -> int:
    async with maker() as s:
        return await extract_pending_emails(s, now)


async def get_row(maker: async_sessionmaker[AsyncSession], row_id: uuid.UUID) -> InboundEmail:
    async with maker() as s:
        return await s.get(InboundEmail, row_id)  # type: ignore[return-value]


async def add_trip(
    maker: async_sessionmaker[AsyncSession],
    user: User,
    start: date | None,
    end: date | None,
    role: str = "owner",
) -> uuid.UUID:
    async with maker() as s:
        trip = Trip(title="T", travel_style="road_trip", start_date=start, end_date=end)
        s.add(trip)
        await s.flush()
        s.add(TripMember(trip_id=trip.id, user_id=user.id, role=role))
        await s.commit()
        return trip.id


def hotel(**over: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "type": "accommodation",
        "provider": "Hotel Sol",
        "confirmation_code": "ABC123",
        "starts_at": "2026-12-03T15:00:00+00:00",
        "ends_at": "2026-12-05T11:00:00+00:00",
        "start_location": "Hotel Sol, Lisboa",
        "end_location": None,
        "price": "240.50",
        "currency": "EUR",
        "details": [{"key": "room", "value": "12"}, {"key": "address", "value": "Rua 1"}],
    }
    base.update(over)
    return base


def answer(*bookings: dict[str, Any], is_booking: bool = True, confidence: float = 0.9) -> Any:
    return reply(
        json.dumps({"is_booking": is_booking, "bookings": list(bookings), "confidence": confidence})
    )


async def count(maker: async_sessionmaker[AsyncSession], model: Any) -> int:
    async with maker() as s:
        return int(await s.scalar(select(func.count()).select_from(model)) or 0)
