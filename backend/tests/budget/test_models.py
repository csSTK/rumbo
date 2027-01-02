import uuid
from datetime import date

import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.budget.models import Expense, ExpenseShare, Settlement
from rumbo.trips.models import Day, Trip, TripMember, TripParticipant


async def _user(db: AsyncSession, email: str) -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _trip(db: AsyncSession, *members: User) -> Trip:
    trip = Trip(title="Portugal", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    for user in members:
        db.add(TripMember(trip_id=trip.id, user_id=user.id, role="editor"))
    await db.flush()
    return trip


def _expense(trip: Trip, payer: User, **kwargs: object) -> Expense:
    values: dict[str, object] = {
        "trip_id": trip.id,
        "paid_by_user_id": payer.id,
        "category": "food",
        "amount_minor": 1000,
        "currency": "EUR",
        "amount_trip_minor": 1000,
        "fx_rate": 1,
        "spent_on": date(2027, 5, 1),
        "split_method": "equal",
    }
    return Expense(**(values | kwargs))


async def _setup(db: AsyncSession) -> tuple[User, User, Trip]:
    a = await _user(db, "a@example.com")
    b = await _user(db, "b@example.com")
    trip = await _trip(db, a, b)
    return a, b, trip


async def test_expense_defaults_and_roundtrip(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    client_id = uuid.uuid4()
    booking = Booking(trip_id=trip.id, type="other")
    db_session.add(booking)
    await db_session.flush()
    booking_id = booking.id
    exp = _expense(
        trip, a, id=client_id, day_id=day.id, booking_id=booking_id, note="Dinner", fx_rate="0.92"
    )
    db_session.add(exp)
    await db_session.flush()
    assert exp.id == client_id
    assert exp.version == 1 and exp.deleted_at is None
    assert exp.booking_id == booking_id
    await db_session.execute(delete(Booking).where(Booking.id == booking_id))
    await db_session.refresh(exp)
    assert exp.booking_id is None  # ON DELETE SET NULL


async def test_expense_none_split_method_and_no_day(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    db_session.add(_expense(trip, a, split_method="none"))
    await db_session.flush()


@pytest.mark.parametrize(
    "bad",
    [
        {"category": "souvenirs"},
        {"split_method": "percent"},
        {"amount_minor": -1},
        {"amount_trip_minor": -1},
        {"currency": "eur"},
        {"currency": "EU"},
        {"fx_rate": 0},
        {"fx_rate": -1},
    ],
)
async def test_expense_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    a, _, trip = await _setup(db_session)
    db_session.add(_expense(trip, a, **bad))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_expense_rejects_payer_who_is_not_a_trip_member(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    outsider = await _user(db_session, "x@example.com")
    db_session.add(_expense(trip, outsider))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_expense_payer_must_be_member_of_the_expense_trip(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    other_user = await _user(db_session, "c@example.com")
    await _trip(db_session, other_user)
    db_session.add(_expense(trip, other_user))
    with pytest.raises(IntegrityError):
        await db_session.flush()
    assert a  # member of `trip`, unrelated


async def test_share_roundtrip_and_weight_optional(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    db_session.add_all(
        [
            ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=a.id, share_minor=500),
            ExpenseShare(
                expense_id=exp.id, trip_id=trip.id, user_id=b.id, share_minor=500, weight=2
            ),
        ]
    )
    await db_session.flush()
    rows = (await db_session.scalars(select(ExpenseShare))).all()
    assert {r.weight for r in rows} == {None, 2}


async def test_share_primary_key_is_expense_and_user(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    db_session.add(ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=a.id, share_minor=1))
    await db_session.flush()
    db_session.add(ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=a.id, share_minor=2))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_share_rejects_non_member(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    outsider = await _user(db_session, "x@example.com")
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    db_session.add(
        ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=outsider.id, share_minor=1)
    )
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_share_trip_must_match_expense_trip(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    c = await _user(db_session, "c@example.com")
    other = await _trip(db_session, c)
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    # c is a member of `other`, but the expense belongs to `trip`.
    db_session.add(ExpenseShare(expense_id=exp.id, trip_id=other.id, user_id=c.id, share_minor=1))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize("bad", [{"share_minor": -1}, {"weight": 0}, {"weight": -2}])
async def test_share_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    a, _, trip = await _setup(db_session)
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    values: dict[str, object] = {"share_minor": 1} | bad
    db_session.add(ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=a.id, **values))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deleting_expense_deletes_its_shares(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    db_session.add(ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=a.id, share_minor=1))
    await db_session.flush()
    await db_session.execute(delete(Expense).where(Expense.id == exp.id))
    assert (await db_session.scalars(select(ExpenseShare))).all() == []


async def test_member_with_expenses_can_be_removed_and_stays_a_participant(
    db_session: AsyncSession,
) -> None:
    a, b, trip = await _setup(db_session)
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    db_session.add(ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=b.id, share_minor=1))
    await db_session.flush()
    # The budget rows reference the participant rows, which outlive the membership.
    for user in (a, b):
        await db_session.execute(
            delete(TripMember).where(TripMember.trip_id == trip.id, TripMember.user_id == user.id)
        )
    await db_session.flush()
    kept = await db_session.scalars(
        select(TripParticipant.user_id).where(TripParticipant.trip_id == trip.id)
    )
    assert set(kept) == {a.id, b.id}


async def test_deleting_a_trip_removes_its_budget_rows(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    db_session.add_all(
        [
            ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=b.id, share_minor=1),
            Settlement(
                trip_id=trip.id,
                from_user_id=a.id,
                to_user_id=b.id,
                amount_minor=5,
                currency="EUR",
                settled_on=date(2027, 5, 2),
            ),
        ]
    )
    await db_session.flush()
    # Hard delete (retention purge) defers the member FKs: the cascade drops members first.
    await db_session.execute(text("SET CONSTRAINTS ALL DEFERRED"))
    await db_session.execute(delete(Trip).where(Trip.id == trip.id))
    await db_session.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
    assert (await db_session.scalars(select(Expense))).all() == []
    assert (await db_session.scalars(select(ExpenseShare))).all() == []
    assert (await db_session.scalars(select(Settlement))).all() == []


def _settlement(trip: Trip, a: User, b: User, **kwargs: object) -> Settlement:
    values: dict[str, object] = {
        "trip_id": trip.id,
        "from_user_id": a.id,
        "to_user_id": b.id,
        "amount_minor": 500,
        "currency": "EUR",
        "settled_on": date(2027, 5, 2),
    }
    return Settlement(**(values | kwargs))


async def test_settlement_roundtrip(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)
    s = _settlement(trip, a, b)
    db_session.add(s)
    await db_session.flush()
    assert s.version == 1 and s.deleted_at is None


@pytest.mark.parametrize("outsider_is_sender", [True, False])
async def test_settlement_rejects_non_member_on_either_side(
    db_session: AsyncSession, outsider_is_sender: bool
) -> None:
    a, _, trip = await _setup(db_session)
    outsider = await _user(db_session, "x@example.com")
    pair = (outsider, a) if outsider_is_sender else (a, outsider)
    db_session.add(_settlement(trip, *pair))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize(
    "bad",
    [{"amount_minor": 0}, {"amount_minor": -5}, {"currency": "eur"}, {"same_user": True}],
)
async def test_settlement_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    a, b, trip = await _setup(db_session)
    if bad.pop("same_user", False):
        bad = {"to_user_id": a.id}
    db_session.add(_settlement(trip, a, b, **bad))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deferred_member_fks_still_reject_non_member_at_immediate(
    db_session: AsyncSession,
) -> None:
    # The member FKs are DEFERRABLE INITIALLY IMMEDIATE: deferring them lets the write pass the
    # flush, but the check still runs when the constraints go immediate again (or at commit).
    a, _, trip = await _setup(db_session)
    outsider = await _user(db_session, "x@example.com")
    exp = _expense(trip, a)
    db_session.add(exp)
    await db_session.flush()
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():  # the savepoint rolls back the deferral too
            await db_session.execute(text("SET CONSTRAINTS ALL DEFERRED"))
            db_session.add(
                ExpenseShare(expense_id=exp.id, trip_id=trip.id, user_id=outsider.id, share_minor=1)
            )
            await db_session.flush()  # deferred: no error yet
            await db_session.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
    assert (await db_session.scalars(select(ExpenseShare))).all() == []


async def test_deferred_payer_fk_rejects_non_member_when_checked(
    db_session: AsyncSession,
) -> None:
    a, _, trip = await _setup(db_session)
    outsider = await _user(db_session, "x@example.com")
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(text("SET CONSTRAINTS ALL DEFERRED"))
            db_session.add(_expense(trip, outsider))
            await db_session.flush()  # deferred: no error yet
            await db_session.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
    assert (await db_session.scalars(select(Expense).where(Expense.trip_id == trip.id))).all() == []
    assert a  # member of `trip`, unrelated
