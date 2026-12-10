"""Create an expense from a booking (rumbo-11y.25): POST /trips/{id}/bookings/{bid}/expense."""

import uuid
from datetime import date
from decimal import Decimal

from sqlalchemy import select

from rumbo.budget.models import Expense, FxRate
from tests.bookings.conftest import new_booking, new_id
from tests.helpers.budget import _setup

PRICED = {
    "price_minor": 4500,
    "currency": "EUR",
    "starts_at": "2027-05-01T23:30:00+00:00",
    "timezone": "Europe/Lisbon",
}


def _url(t: str, b: str) -> str:
    return f"/api/trips/{t}/bookings/{b}/expense"


async def test_creates_expense_from_price_currency_and_local_date(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    # 23:30 UTC is 00:30 on the 2nd in Lisbon summer time (UTC+1).
    booking = await new_booking(a, t, **PRICED)
    r = await a.post(_url(t, booking["id"]), {})
    assert r.status_code == 201, r.text
    e = r.json()
    assert e["booking_id"] == booking["id"]
    assert e["amount_minor"] == 4500 and e["currency"] == "EUR" and e["amount_trip_minor"] == 4500
    assert e["spent_on"] == "2027-05-02"
    assert e["category"] == "transport"
    assert e["paid_by_user_id"] == ids["a"]
    # No travellers: split equally among all members.
    assert e["split_method"] == "equal"
    assert {s["user_id"] for s in e["shares"]} == {ids["a"], ids["b"], ids["c"]}


async def test_split_goes_to_the_bookings_travellers(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    booking = await new_booking(a, t, traveller_ids=[ids["a"], ids["b"]], **PRICED)
    r = await a.post(_url(t, booking["id"]), {})
    assert r.status_code == 201, r.text
    assert {s["user_id"] for s in r.json()["shares"]} == {ids["a"], ids["b"]}


async def test_utc_date_without_timezone_and_category_by_type(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    booking = await new_booking(
        a, t, type="campsite", price_minor=100, currency="EUR", starts_at="2027-05-01T23:30:00Z"
    )
    e = (await a.post(_url(t, booking["id"]), {})).json()
    assert e["spent_on"] == "2027-05-01" and e["category"] == "accommodation"


async def test_foreign_currency_is_converted(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    db_session.add(FxRate(rate_date=date(2027, 5, 1), currency="USD", rate=Decimal("2")))
    await db_session.flush()
    booking = await new_booking(
        a, t, price_minor=1000, currency="USD", starts_at="2027-05-01T10:00:00Z"
    )
    e = (await a.post(_url(t, booking["id"]), {})).json()
    assert e["currency"] == "USD" and e["amount_trip_minor"] == 500


async def test_booking_without_price_is_refused_with_code(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    booking = await new_booking(a, t)
    r = await a.post(_url(t, booking["id"]), {})
    assert r.status_code == 422
    assert r.json()["code"] == "booking_no_price"
    assert (await db_session.scalars(select(Expense))).first() is None


async def test_second_call_conflicts_while_expense_is_live(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    booking = await new_booking(a, t, **PRICED)
    first = (await a.post(_url(t, booking["id"]), {})).json()
    r = await a.post(_url(t, booking["id"]), {})
    assert r.status_code == 409 and r.json()["code"] == "booking_expense_exists"
    # After the expense is deleted a new one can be created.
    assert (await a.delete(f"/api/trips/{t}/expenses/{first['id']}")).status_code == 204
    assert (await a.post(_url(t, booking["id"]), {})).status_code == 201


async def test_viewer_forbidden_outsider_and_foreign_booking_not_found(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, c, d, _, t = await _setup(make_actor, db_session)
    booking = await new_booking(a, t, **PRICED)
    assert (await c.post(_url(t, booking["id"]), {})).status_code == 403
    assert (await d.post(_url(t, booking["id"]), {})).status_code == 404
    assert (await a.post(_url(t, new_id()), {})).status_code == 404
    other = (await a.post("/api/trips", {"title": "Other", "travel_style": "road_trip"})).json()
    foreign = await new_booking(a, other["id"], **PRICED)
    assert (await a.post(_url(t, foreign["id"]), {})).status_code == 404


async def _absent(db_session, t: str, day_id: str, *user_ids: str) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips.models import DayAbsence

    for u in user_ids:
        db_session.add(
            DayAbsence(
                id=uuid.uuid4(),
                trip_id=uuid.UUID(t),
                day_id=uuid.UUID(day_id),
                user_id=uuid.UUID(u),
            )
        )
    await db_session.flush()


async def _dated_trip(make_actor, db_session):  # type: ignore[no-untyped-def]
    # Trip starts 2027-05-01; the PRICED booking falls on 2027-05-02 (day position 1).
    a, _, _, _, ids, t = await _setup(make_actor, db_session, start_date="2027-05-01")
    days = [(await a.post(f"/api/trips/{t}/days", {})).json()["id"] for _ in range(2)]
    return a, ids, t, days


async def test_split_skips_members_absent_on_the_booking_date(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, ids, t, days = await _dated_trip(make_actor, db_session)
    await _absent(db_session, t, days[1], ids["b"])
    booking = await new_booking(a, t, **PRICED)
    r = await a.post(_url(t, booking["id"]), {})
    assert r.status_code == 201, r.text
    assert {s["user_id"] for s in r.json()["shares"]} == {ids["a"], ids["c"]}


async def test_absence_on_another_day_does_not_change_the_split(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, ids, t, days = await _dated_trip(make_actor, db_session)
    await _absent(db_session, t, days[0], ids["b"])
    booking = await new_booking(a, t, **PRICED)
    r = await a.post(_url(t, booking["id"]), {})
    assert {s["user_id"] for s in r.json()["shares"]} == {ids["a"], ids["b"], ids["c"]}


async def test_split_is_all_members_when_the_date_has_no_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, ids, t, days = await _dated_trip(make_actor, db_session)
    await _absent(db_session, t, days[1], ids["b"])
    booking = await new_booking(
        a, t, price_minor=100, currency="EUR", starts_at="2027-06-20T10:00:00Z"
    )
    r = await a.post(_url(t, booking["id"]), {})
    assert {s["user_id"] for s in r.json()["shares"]} == {ids["a"], ids["b"], ids["c"]}


async def test_split_is_all_members_when_everyone_is_absent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, ids, t, days = await _dated_trip(make_actor, db_session)
    await _absent(db_session, t, days[1], ids["a"], ids["b"], ids["c"])
    booking = await new_booking(a, t, **PRICED)
    r = await a.post(_url(t, booking["id"]), {})
    assert {s["user_id"] for s in r.json()["shares"]} == {ids["a"], ids["b"], ids["c"]}


async def test_travellers_win_over_day_participants(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, ids, t, days = await _dated_trip(make_actor, db_session)
    await _absent(db_session, t, days[1], ids["b"])
    booking = await new_booking(a, t, traveller_ids=[ids["a"], ids["b"]], **PRICED)
    r = await a.post(_url(t, booking["id"]), {})
    assert {s["user_id"] for s in r.json()["shares"]} == {ids["a"], ids["b"]}
