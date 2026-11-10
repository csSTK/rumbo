"""Import review API (rumbo-2m3.4): list, confirm a draft into a Booking, dismiss, ignore, retry.

The extracted drafts are untrusted proposals; only a user's explicit confirm creates a Booking,
with the fields the client sends (validated like the bookings API), at most once per draft.
"""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.models import Booking, InboundEmail
from tests.bookings.conftest import Actor, new_id, new_shared_place, new_trip
from tests.bookings.test_api import invite

BASE = "/api/inbox/emails"
NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)


def draft(**extra: Any) -> dict[str, Any]:
    return {
        "type": "accommodation",
        "provider": "Hotel Sol",
        "confirmation_code": "ABC123",
        "starts_at": "2027-05-01T14:00:00+00:00",
        "ends_at": "2027-05-03T10:00:00+00:00",
        "start_location": "Lisboa",
        "price_minor": 24050,
        "currency": "EUR",
        "details": {},
        **extra,
    }


async def make_email(
    db: AsyncSession,
    actor: Actor,
    *,
    status: str = "needs_review",
    drafts: list[dict[str, Any]] | None = None,
    error: str | None = None,
    raw_key: str | None = "a" * 32,
    subject: str = "Your booking",
    received_at: datetime = NOW,
) -> uuid.UUID:
    user = (await db.execute(select(User).where(User.email == actor.email))).scalar_one()
    row = InboundEmail(
        user_id=user.id,
        message_id=f"<{uuid.uuid4()}@x>",
        received_at=received_at,
        subject=subject,
        sender="hotel@example.com",
        raw_object_key=raw_key,
        status=status,
        error=error,
        extracted={
            "is_booking": True,
            "confidence": 0.9,
            "dropped": 0,
            "bookings": drafts if drafts is not None else [draft()],
        },
        extraction_attempts=3 if status == "failed" else 0,
        next_attempt_at=NOW if status == "failed" else None,
    )
    db.add(row)
    await db.flush()
    return row.id


async def bookings_of(db: AsyncSession, trip: str) -> list[Booking]:
    rows = await db.scalars(select(Booking).where(Booking.trip_id == uuid.UUID(trip)))
    return list(rows)


def confirm_url(email_id: object, index: int = 0) -> str:
    return f"{BASE}/{email_id}/drafts/{index}/confirm"


def body(trip: str, **fields: Any) -> dict[str, Any]:
    booking = {"type": "accommodation", "provider": "Hotel Sol", **fields}
    return {"trip_id": trip, "booking": booking}


# --- list / detail -----------------------------------------------------------------------


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.get(BASE)).status_code == 401


async def test_list_defaults_to_open_statuses_with_drafts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    review = await make_email(db_session, a)
    failed = await make_email(db_session, a, status="failed", error="ai_key_required", drafts=[])
    await make_email(db_session, a, status="parsed")
    await make_email(db_session, a, status="ignored")
    r = await a.get(BASE)
    assert r.status_code == 200
    rows = {x["id"]: x for x in r.json()}
    assert set(rows) == {str(review), str(failed)}
    one = rows[str(review)]
    assert one["subject"] == "Your booking" and one["sender"] == "hotel@example.com"
    assert one["status"] == "needs_review" and one["error"] is None
    assert one["drafts"][0]["index"] == 0
    assert one["drafts"][0]["provider"] == "Hotel Sol"
    assert one["drafts"][0]["confirmed_booking_id"] is None
    assert one["drafts"][0]["dismissed"] is False
    assert rows[str(failed)]["error"] == "ai_key_required"
    # no storage key or raw content ever leaves the server
    assert "raw_object_key" not in one


async def test_list_status_filter(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await make_email(db_session, a)
    parsed = await make_email(db_session, a, status="parsed")
    r = await a.get(f"{BASE}?status=parsed")
    assert [x["id"] for x in r.json()] == [str(parsed)]
    assert (await a.get(f"{BASE}?status=bogus")).status_code == 422


async def test_list_newest_first_and_only_own(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    old = await make_email(db_session, a, received_at=NOW - timedelta(days=2))
    new = await make_email(db_session, a, received_at=NOW)
    await make_email(db_session, b)
    ids = [x["id"] for x in (await a.get(BASE)).json()]
    assert ids == [str(new), str(old)]


async def test_detail(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    eid = await make_email(db_session, a)
    r = await a.get(f"{BASE}/{eid}")
    assert r.status_code == 200 and r.json()["id"] == str(eid)
    assert (await a.get(f"{BASE}/{new_id()}")).status_code == 404


# --- scoping -----------------------------------------------------------------------------


async def test_foreign_email_is_404_everywhere(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    eid = await make_email(db_session, a, status="failed", error="ai_key_required")
    trip = await new_trip(b)
    assert (await b.get(f"{BASE}/{eid}")).status_code == 404
    assert (await b.post(confirm_url(eid), body(trip))).status_code == 404
    assert (await b.post(f"{BASE}/{eid}/drafts/0/dismiss")).status_code == 404
    assert (await b.post(f"{BASE}/{eid}/ignore")).status_code == 404
    assert (await b.post(f"{BASE}/{eid}/retry")).status_code == 404
    assert (await b.get(BASE)).json() == []
    row = await db_session.get(InboundEmail, eid)
    assert row is not None and row.status == "failed"
    assert await bookings_of(db_session, trip) == []


# --- confirm -----------------------------------------------------------------------------


async def test_confirm_creates_one_booking_with_source_and_link(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    eid = await make_email(db_session, a)
    r = await a.post(confirm_url(eid), body(trip))
    assert r.status_code == 201, r.text
    out = r.json()
    assert out["source"] == "email" and out["trip_id"] == trip
    rows = await bookings_of(db_session, trip)
    assert len(rows) == 1
    assert rows[0].source == "email" and rows[0].inbound_email_id == eid
    # a list/get through the normal bookings API sees it
    assert len((await a.get(f"/api/trips/{trip}/bookings")).json()) == 1
    # only draft confirmed -> the email is done
    row = await db_session.get(InboundEmail, eid)
    await db_session.refresh(row)
    assert row is not None and row.status == "parsed"
    assert row.extracted["bookings"][0]["confirmed_booking_id"] == out["id"]


async def test_confirm_uses_the_edited_fields(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    place = await new_shared_place(db_session)
    eid = await make_email(db_session, a)
    r = await a.post(
        confirm_url(eid),
        body(
            trip,
            provider="  Casa Mar ",
            confirmation_code="ZZ9",
            price_minor=9900,
            currency="EUR",
            start_place_id=place,
            details={"check_in_time": "16:00"},
        ),
    )
    assert r.status_code == 201, r.text
    out = r.json()
    assert out["provider"] == "Casa Mar" and out["confirmation_code"] == "ZZ9"
    assert out["price_minor"] == 9900 and out["start_place_id"] == place
    assert out["details"] == {"check_in_time": "16:00:00"}


async def test_confirm_rejects_invalid_fields_and_creates_nothing(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    eid = await make_email(db_session, a)
    bad: list[dict[str, Any]] = [
        {"type": "nope"},
        {"type": "flight", "details": {}},  # flight_number required
        {"type": "train", "details": {"flight_number": "X"}},
        {"type": "train", "price_minor": 5},  # price without currency
        {"type": "train", "starts_at": "2027-05-02T08:00:00"},  # naive instant
        {"type": "train", "start_place_id": new_id()},  # unknown place
        {"type": "train", "stop_id": new_id()},
        {"type": "train", "source": "manual"},
        {"type": "train", "inbound_email_id": new_id()},
        {"type": "train", "attachment_key": "a" * 32},
    ]
    for booking in bad:
        r = await a.post(confirm_url(eid), {"trip_id": trip, "booking": booking})
        assert r.status_code == 422, booking
    assert (await a.post(confirm_url(eid), {"booking": {"type": "train"}})).status_code == 422
    assert await bookings_of(db_session, trip) == []
    row = await db_session.get(InboundEmail, eid)
    await db_session.refresh(row)
    assert row is not None and row.status == "needs_review"
    assert row.extracted["bookings"][0].get("confirmed_booking_id") is None


async def test_confirm_needs_editor_role(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    a = await make_actor("a@example.com")
    trip = await new_trip(owner)
    await invite(owner, trip, "a@example.com", "viewer")
    eid = await make_email(db_session, a)
    assert (await a.post(confirm_url(eid), body(trip))).status_code == 403
    # unknown trip / not a member
    assert (await a.post(confirm_url(eid), body(new_id()))).status_code == 404
    stranger_trip = await new_trip(await make_actor("c@example.com"))
    assert (await a.post(confirm_url(eid), body(stranger_trip))).status_code == 404
    assert await bookings_of(db_session, trip) == []


async def test_confirm_into_trip_as_editor(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    a = await make_actor("a@example.com")
    trip = await new_trip(owner)
    await invite(owner, trip, "a@example.com", "editor")
    eid = await make_email(db_session, a)
    assert (await a.post(confirm_url(eid), body(trip))).status_code == 201


async def test_double_confirm_creates_one_booking(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    eid = await make_email(db_session, a, drafts=[draft(), draft(provider="Other")])
    first = await a.post(confirm_url(eid, 0), body(trip))
    assert first.status_code == 201
    second = await a.post(confirm_url(eid, 0), body(trip))
    assert second.status_code == 409
    assert len(await bookings_of(db_session, trip)) == 1
    # the other draft is still open and independent
    row = await db_session.get(InboundEmail, eid)
    await db_session.refresh(row)
    assert row is not None and row.status == "needs_review"
    assert (await a.post(confirm_url(eid, 1), body(trip))).status_code == 201
    await db_session.refresh(row)
    assert row.status == "parsed"
    assert len(await bookings_of(db_session, trip)) == 2


async def test_confirm_bad_index_and_wrong_status(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    eid = await make_email(db_session, a)
    assert (await a.post(confirm_url(eid, 5), body(trip))).status_code == 404
    for status in ("failed", "ignored", "parsed", "pending"):
        other = await make_email(db_session, a, status=status)
        assert (await a.post(confirm_url(other), body(trip))).status_code == 409, status
    assert await bookings_of(db_session, trip) == []


# --- dismiss / ignore --------------------------------------------------------------------


async def test_dismiss_all_drafts_marks_parsed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    eid = await make_email(db_session, a, drafts=[draft(), draft()])
    r = await a.post(f"{BASE}/{eid}/drafts/0/dismiss")
    assert r.status_code == 200 and r.json()["status"] == "needs_review"
    assert r.json()["drafts"][0]["dismissed"] is True
    # a dismissed draft cannot be confirmed
    assert (await a.post(confirm_url(eid, 0), body(trip))).status_code == 409
    r = await a.post(f"{BASE}/{eid}/drafts/1/dismiss")
    assert r.json()["status"] == "parsed"
    assert await bookings_of(db_session, trip) == []


async def test_ignore(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    eid = await make_email(db_session, a)
    r = await a.post(f"{BASE}/{eid}/ignore")
    assert r.status_code == 200 and r.json()["status"] == "ignored"
    assert (await a.post(confirm_url(eid), body(trip))).status_code == 409
    assert await bookings_of(db_session, trip) == []
    # no longer in the default list
    assert (await a.get(BASE)).json() == []


async def test_ignore_a_parsed_email_is_refused(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    eid = await make_email(db_session, a, status="parsed")
    assert (await a.post(f"{BASE}/{eid}/ignore")).status_code == 409


# --- retry -------------------------------------------------------------------------------


async def test_retry_failed_resets_extraction_state(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    eid = await make_email(db_session, a, status="failed", error="ai_key_required")
    r = await a.post(f"{BASE}/{eid}/retry")
    assert r.status_code == 200 and r.json()["status"] == "pending"
    row = await db_session.get(InboundEmail, eid)
    await db_session.refresh(row)
    assert row is not None
    assert row.status == "pending" and row.error is None
    assert row.extraction_attempts == 0 and row.next_attempt_at is None


async def test_retry_only_for_failed_with_raw_mail(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    for status in ("ignored", "parsed", "needs_review", "pending"):
        eid = await make_email(db_session, a, status=status)
        assert (await a.post(f"{BASE}/{eid}/retry")).status_code == 409, status
    purged = await make_email(db_session, a, status="failed", raw_key=None)
    assert (await a.post(f"{BASE}/{purged}/retry")).status_code == 409
    row = await db_session.get(InboundEmail, purged)
    assert row is not None and row.status == "failed"


async def test_booking_count_unchanged_by_listing(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await make_email(db_session, a)
    await a.get(BASE)
    assert await db_session.scalar(select(func.count()).select_from(Booking)) == 0


async def test_confirm_integrity_error_is_409_and_leaves_draft_open(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from sqlalchemy.exc import IntegrityError

    a = await make_actor("a@example.com")
    trip = await new_trip(a)
    eid = await make_email(db_session, a)
    await db_session.commit()  # the rollback in the handler must not drop the fixture row

    async def clash(*args: Any, **kwargs: Any) -> None:
        raise IntegrityError("insert", {}, Exception("duplicate key"))

    monkeypatch.setattr("rumbo.bookings.inbox_service.service.add_booking", clash)
    r = await a.post(confirm_url(eid), body(trip))
    assert r.status_code == 409
    row = await db_session.get(InboundEmail, eid)
    await db_session.refresh(row)
    assert row is not None and row.status == "needs_review"
    assert row.extracted["bookings"][0].get("confirmed_booking_id") is None
