"""Email import end to end (rumbo-hm7.1): IMAP poll -> extraction -> review confirm -> Booking.

Nothing is seeded: the inbound row comes from the poll job, the draft from the extraction job and
the Booking from the review API. Fakes sit only at the `integrations/` adapters (mailbox, LLM,
geocoder). Everything commits for real, so the test cleans up what it creates.
"""

import json
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, date, datetime
from email.message import EmailMessage

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.schemas import ProviderConfigIn
from rumbo.auth.models import MagicLinkToken, User
from rumbo.bookings.inbox_router import get_inbound_storage
from rumbo.bookings.models import Booking, InboundEmail
from rumbo.common.db import get_session
from rumbo.common.storage import FileStorage
from rumbo.config import Settings, get_settings
from rumbo.integrations.geocoding.base import GeocodedPlace
from rumbo.jobs.booking_extraction import extract_pending_emails
from rumbo.jobs.inbound_email_poll import poll_inbound_email
from rumbo.main import create_app
from rumbo.trips.models import Place, Trip
from tests.auth.conftest import FakeMailer, sign_in
from tests.bookings.conftest import with_storage
from tests.helpers.llm import DraftClient, reply
from tests.jobs.test_inbound_email_poll import FakeMailbox
from tests.trips.conftest import Actor

NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)
ADDRESS = "trips@example.com"
KEY = "sk-ant-api03-SECRETSECRETSECRETSECRETSECRETSECRET-a1b2"


class FakeGeocoder:
    async def search(
        self,
        query: str,
        near: tuple[float, float] | None = None,
        bbox: tuple[float, float, float, float] | None = None,
        scope: str | None = None,
        lang: str | None = None,
    ) -> list[GeocodedPlace]:
        return [
            GeocodedPlace(
                name=query.split(",")[0],
                longitude=-9.1,
                latitude=38.7,
                address=None,
                country_code="PT",
                timezone="Europe/Lisbon",
                category=None,
                external_ref=f"fake:{uuid.uuid4().hex}",
            )
        ]


@pytest.fixture
async def cleanup(maker: async_sessionmaker[AsyncSession]) -> AsyncIterator[list[uuid.UUID]]:
    """Trips this test creates (committed through the API); users go with the `maker` fixture."""
    trips: list[uuid.UUID] = []
    yield trips
    async with maker() as s:
        # Bookings first: booking_travellers references trip_members, so deleting the trip
        # (which cascades to both) in one statement can violate that FK.
        await s.execute(delete(Booking).where(Booking.trip_id.in_(trips)))
        await s.execute(delete(Trip).where(Trip.id.in_(trips)))
        await s.execute(delete(Place).where(Place.external_ref.like("fake:%")))
        # The sign-in link was requested for an address without an account: it carries only the
        # email (no user_id), so deleting the user does not cascade to it. A used row left behind
        # would be purged by (and miscounted in) tests/jobs/test_auth_cleanup.py.
        await s.execute(
            delete(MagicLinkToken).where(MagicLinkToken.email.like("inb-%@example.com"))
        )
        await s.commit()


async def test_poll_extract_confirm_creates_email_booking_linked_to_the_polled_mail(
    monkeypatch: pytest.MonkeyPatch,
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    settings: Settings,
    mailer: FakeMailer,
    cleanup: list[uuid.UUID],
) -> None:
    # --- wiring: fakes at the adapters only -------------------------------------------------
    box = FakeMailbox({})
    llm = DraftClient()
    job_settings = Settings(
        IMAP_ADDRESS=ADDRESS,
        IMAP_HOST="imap.example.com",
        IMAP_USER="bot",
        IMAP_PASSWORD="pw",  # noqa: S106
        IMAP_MAX_BYTES=100_000,
    )  # type: ignore[call-arg]
    for job in ("inbound_email_poll", "booking_extraction"):
        monkeypatch.setattr(f"rumbo.jobs.{job}.get_settings", lambda: job_settings)
        monkeypatch.setattr(f"rumbo.jobs.{job}.get_sessionmaker", lambda: maker)
        monkeypatch.setattr(f"rumbo.jobs.{job}.get_storage", lambda s: storage)
    monkeypatch.setattr("rumbo.jobs.inbound_email_poll.get_mailbox", lambda s: box)
    monkeypatch.setattr("rumbo.jobs.booking_extraction.get_geocoder", lambda s: FakeGeocoder())
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", lambda provider, **kw: llm)

    # --- a signed-in user whose requests use real, committing sessions -----------------------
    app = create_app()

    async def committing_session() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s

    app.dependency_overrides[get_session] = committing_session
    app.dependency_overrides[get_settings] = lambda: settings
    app.dependency_overrides[get_inbound_storage] = lambda: storage
    email = f"inb-{uuid.uuid4().hex[:10]}@example.com"
    async with AsyncClient(
        transport=ASGITransport(app=app, client=("203.0.113.9", 1234)),  # type: ignore[arg-type]
        base_url="https://app.test",
    ) as client:
        await sign_in(client, mailer, email)
        actor = Actor(client, email, app)
        with_storage(actor, storage)
        async with maker() as s:
            user = (await s.execute(select(User).where(User.email == email))).scalar_one()
            await ai_service.save_config(s, user.id, "anthropic", ProviderConfigIn(api_key=KEY))
        r = await actor.post(
            "/api/trips",
            {
                "title": "Portugal",
                "travel_style": "road_trip",
                "start_date": "2026-12-01",
                "end_date": "2026-12-10",
            },
        )
        assert r.status_code == 201, r.text
        trip_id = r.json()["id"]
        cleanup.append(uuid.UUID(trip_id))

        # --- 1. poll: the mail arrives in the mailbox, the job stores it -----------------------
        msg = EmailMessage()
        msg["To"] = f"Trips <trips+{user.inbox_token}@example.com>"
        msg["From"] = "Hotel Sol <noreply@hotelsol.example>"
        msg["Subject"] = "Booking confirmation"
        msg["Message-ID"] = "<chain-1@mail.example>"
        msg.set_content("Your reservation at Hotel Sol is confirmed.")
        box.messages = {"7": bytes(msg)}
        async with maker() as s:
            assert await poll_inbound_email(s, NOW) == 1
        assert box.seen == {"7"}
        async with maker() as s:
            (polled,) = (
                await s.scalars(select(InboundEmail).where(InboundEmail.user_id == user.id))
            ).all()
        assert polled.status == "pending" and polled.message_id == "<chain-1@mail.example>"

        # --- 2. extraction: the fake LLM answers, the row becomes a draft for review -----------
        llm.script = [
            reply(
                json.dumps(
                    {
                        "is_booking": True,
                        "confidence": 0.9,
                        "bookings": [
                            {
                                "type": "accommodation",
                                "provider": "Hotel Sol",
                                "confirmation_code": "ABC123",
                                "starts_at": "2026-12-03T15:00:00+00:00",
                                "ends_at": "2026-12-05T11:00:00+00:00",
                                "start_location": "Hotel Sol, Lisboa",
                                "end_location": None,
                                "price": "240.50",
                                "currency": "EUR",
                                "details": [],
                            }
                        ],
                    }
                )
            )
        ]
        async with maker() as s:
            assert await extract_pending_emails(s, NOW) == 1

        # --- 3. review: the user confirms the draft the API shows -------------------------------
        r = await actor.get("/api/inbox/emails")
        assert r.status_code == 200, r.text
        (item,) = r.json()
        assert item["id"] == str(polled.id) and item["status"] == "needs_review"
        (draft,) = item["drafts"]
        assert draft["trip_id"] == trip_id  # matched by the trip's dates
        fields = {
            k: draft[k]
            for k in (
                "type",
                "provider",
                "confirmation_code",
                "starts_at",
                "ends_at",
                "start_place_id",
                "price_minor",
                "currency",
            )
        }
        r = await actor.post(
            f"/api/inbox/emails/{item['id']}/drafts/{draft['index']}/confirm",
            {"trip_id": trip_id, "booking": fields},
        )
        assert r.status_code == 201, r.text
        out = r.json()

    # --- the resulting Booking ---------------------------------------------------------------
    async with maker() as s:
        (booking,) = (
            await s.scalars(select(Booking).where(Booking.trip_id == uuid.UUID(trip_id)))
        ).all()
        row = await s.get(InboundEmail, polled.id)
    assert str(booking.id) == out["id"]
    assert booking.source == "email"
    assert booking.inbound_email_id == polled.id
    assert row is not None and row.user_id == user.id == polled.user_id
    assert row.status == "parsed"
    assert booking.type == "accommodation" and booking.provider == "Hotel Sol"
    assert booking.confirmation_code == "ABC123" and booking.price_minor == 24050
    assert booking.deleted_at is None
    assert date(2026, 12, 1) <= booking.starts_at.date() <= date(2026, 12, 10)  # type: ignore[union-attr]
