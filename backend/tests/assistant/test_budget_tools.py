import json
import uuid

from sqlalchemy import select

from rumbo.assistant.models import ChatMessage
from rumbo.auth.models import User
from rumbo.budget.models import Expense
from rumbo.trips.models import TripMember
from tests.assistant.test_checklist_tool import _events, _tool_result
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool


async def _expenses(db, tid):  # type: ignore[no-untyped-def]
    db.expire_all()
    rows = await db.scalars(
        select(Expense).where(Expense.trip_id == uuid.UUID(tid), Expense.deleted_at.is_(None))
    )
    return list(rows)


async def _propose(a, llm, sid, **args):  # type: ignore[no-untyped-def]
    base = {
        "summary": "Dinner",
        "category": "food",
        "amount_minor": 4250,
        "currency": "EUR",
        "spent_on": "2026-11-10",
    }
    llm.script = [reply(tool("propose_expense", "e1", **{**base, **args})), reply("Confirm?")]
    events = _events(await send_message(a, sid, "we paid dinner"))
    return next((d for n, d in events if n == "proposal"), None)


async def _member(db, tid, role):  # type: ignore[no-untyped-def]
    u = User(email=f"{uuid.uuid4().hex[:8]}@example.com", display_name="Ana")
    db.add(u)
    await db.flush()
    db.add(TripMember(trip_id=uuid.UUID(tid), user_id=u.id, role=role))
    await db.commit()
    return u


async def test_proposal_saves_nothing_until_confirm_then_creates_expense(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    card = await _propose(a, llm, sid, day_id=d1["id"], note="Tapas")
    assert card is not None and card["ops"][0]["op"] == "add_expense"
    msg = await db_session.get(ChatMessage, uuid.UUID(card["message_id"]))
    assert msg is not None and msg.proposal is not None
    assert msg.proposal["display"][0]["code"] == "add_expense_split"
    params = msg.proposal["display"][0]["params"]
    assert params["amount"] == "42.50" and params["date"] == "2026-11-10"
    assert params["split"] == "none" and params["payer_id"]
    assert await _expenses(db_session, tid) == []
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    (e,) = await _expenses(db_session, tid)
    assert (e.amount_minor, e.currency, e.category, e.note) == (4250, "EUR", "food", "Tapas")
    assert str(e.day_id) == d1["id"]


async def test_rejects_invalid_expense_input(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    stranger = str(uuid.uuid4())
    uid = str(uuid.uuid4())
    bad = [
        ({"amount_minor": -1}, "Invalid arguments"),
        ({"amount_minor": 2_000_000_001}, "Invalid arguments"),
        ({"currency": "euro"}, "Invalid arguments"),
        ({"currency": "XXX"}, "unknown ISO 4217"),
        ({"category": "gambling"}, "Invalid arguments"),
        ({"spent_on": "yesterday"}, "Invalid arguments"),
        ({"day_id": stranger}, "Day not found"),
        ({"paid_by_user_id": stranger}, "paid_by_user_id must be a member"),
        (
            {"split_method": "equal", "shares": [{"user_id": stranger}]},
            "shares can only name trip members",
        ),
        (
            {"split_method": "equal", "shares": [{"user_id": uid}, {"user_id": uid}]},
            "only once in shares",
        ),
        ({"split_method": "none", "shares": [{"user_id": stranger}]}, "shares can only name"),
        ({"split_method": "exact", "amount_minor": 100, "shares": []}, "needs an amount"),
    ]
    for extra, expected in bad:
        assert await _propose(a, llm, sid, **extra) is None, extra
        result = _tool_result(llm)
        assert '"is_error": true' in result
        assert expected in result, (extra, result)
    assert await _expenses(db_session, tid) == []


async def test_rejects_split_rules_for_members(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    me = str(await db_session.scalar(select(TripMember.user_id)))
    cases = [
        ({"split_method": "none", "shares": [{"user_id": me}]}, "takes no shares"),
        (
            {
                "split_method": "exact",
                "amount_minor": 100,
                "shares": [{"user_id": me, "amount_minor": 50}],
            },
            "must add up",
        ),
        ({"split_method": "shares", "shares": [{"user_id": me}]}, "needs a weight"),
    ]
    for extra, expected in cases:
        assert await _propose(a, llm, sid, **extra) is None, extra
        assert expected in _tool_result(llm), (extra, _tool_result(llm))


async def test_confirm_applies_payer_and_split_among_members(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    other = await _member(db_session, tid, "editor")
    other_id = other.id
    card = await _propose(
        a,
        llm,
        sid,
        paid_by_user_id=str(other.id),
        split_method="equal",
        shares=[{"user_id": str(other.id)}],
    )
    assert card is not None
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    (e,) = await _expenses(db_session, tid)
    assert e.paid_by_user_id == other_id and e.split_method == "equal"


async def test_confirm_goes_stale_when_payer_left_the_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    other = await _member(db_session, tid, "editor")
    card = await _propose(a, llm, sid, paid_by_user_id=str(other.id))
    assert card is not None
    row = await db_session.scalar(
        select(TripMember).where(
            TripMember.trip_id == uuid.UUID(tid), TripMember.user_id == other.id
        )
    )
    await db_session.delete(row)
    await db_session.commit()
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 409
    assert await _expenses(db_session, tid) == []


async def test_confirm_rechecks_editor_role(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    card = await _propose(a, llm, sid)
    assert card is not None
    me = await db_session.scalar(
        select(TripMember).where(TripMember.trip_id == uuid.UUID(tid), TripMember.role == "owner")
    )
    assert me is not None
    me.role = "viewer"
    await db_session.commit()
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 403
    assert await _expenses(db_session, tid) == []


async def test_viewer_gets_budget_summary_but_no_propose_expense(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    db_session.add(
        Expense(
            trip_id=uuid.UUID(tid),
            paid_by_user_id=(await db_session.scalar(select(TripMember.user_id))),
            category="fuel",
            amount_minor=6000,
            currency="EUR",
            amount_trip_minor=6000,
            fx_rate=1,
            spent_on=__import__("datetime").date(2026, 11, 9),
            split_method="none",
        )
    )
    await db_session.commit()
    llm.script = [reply(tool("get_budget_summary", "b1")), reply("ok")]
    await send_message(a, sid, "how much did we spend")
    out = _tool_result(llm)
    assert "fuel" in out and "6000" in out and "EUR" in out


async def test_budget_summary_not_reachable_cross_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.assistant.tools import ToolContext, run_tool
    from rumbo.trips.access import TripAccess
    from rumbo.trips.models import Trip

    u = User(email="v@example.com")
    db_session.add(u)
    await db_session.flush()
    t = Trip(title="T", travel_style="road_trip", vehicle_profile="car")
    db_session.add(t)
    await db_session.flush()
    db_session.add(TripMember(trip_id=t.id, user_id=u.id, role="viewer"))
    await db_session.flush()
    ctx = ToolContext(
        db=db_session,
        access=TripAccess(trip=t, user=u, role="viewer"),
        geocoder=None,  # type: ignore[arg-type]
    )
    r = await run_tool(ctx, "get_budget_summary", {})
    assert not r.is_error and r.proposal is None
    r = await run_tool(ctx, "propose_expense", {})
    assert r.is_error


async def _tool_ctx(make_actor, db_session):  # type: ignore[no-untyped-def]
    from rumbo.assistant.tools import ToolContext
    from rumbo.trips.access import TripAccess
    from rumbo.trips.models import Trip

    a, tid, d1, d2, *_ = await setup_chat(make_actor, db_session, ai=False)
    trip = await db_session.get(Trip, uuid.UUID(tid))
    assert trip is not None
    me = await db_session.scalar(
        select(User)
        .join(TripMember, TripMember.user_id == User.id)
        .where(TripMember.trip_id == trip.id)
    )
    assert me is not None
    ctx = ToolContext(
        db=db_session,
        access=TripAccess(trip=trip, user=me, role="owner"),
        geocoder=None,  # type: ignore[arg-type]
    )
    return ctx, trip, me, d1, d2


def _expense(trip, payer, day_id, amount):  # type: ignore[no-untyped-def]
    from datetime import date
    from decimal import Decimal

    return Expense(
        trip_id=trip.id,
        day_id=uuid.UUID(day_id),
        paid_by_user_id=payer.id,
        category="food",
        amount_minor=amount,
        currency=trip.currency,
        amount_trip_minor=amount,
        fx_rate=Decimal(1),
        spent_on=date(2026, 11, 10),
        split_method="equal",
    )


async def test_daily_budget_is_labelled_per_person(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.assistant.tools import run_tool

    ctx, trip, _me, _d1, _d2 = await _tool_ctx(make_actor, db_session)
    trip.daily_budget_minor, trip.daily_budget_currency = 5000, trip.currency
    await db_session.flush()
    r = json.loads((await run_tool(ctx, "get_budget_summary", {})).content)
    assert r["daily_budget"]["per"] == "person"
    t = json.loads((await run_tool(ctx, "get_trip", {})).content)
    assert t["daily_budget_per_person_minor"] == 5000
    assert "daily_budget_minor" not in t


async def test_group_spend_is_compared_with_budget_times_day_participants(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.assistant.tools import run_tool
    from rumbo.trips.models import DayAbsence

    ctx, trip, me, d1, d2 = await _tool_ctx(make_actor, db_session)
    other = await _member(db_session, str(trip.id), "editor")
    trip.daily_budget_minor, trip.daily_budget_currency = 5000, trip.currency
    # day 1: two participants -> 10000 allowed, 9000 spent; day 2: one is absent -> 5000
    # allowed, 7000 spent
    db_session.add_all(
        [
            _expense(trip, me, d1["id"], 9000),
            _expense(trip, me, d2["id"], 7000),
            DayAbsence(trip_id=trip.id, day_id=uuid.UUID(d2["id"]), user_id=other.id),
        ]
    )
    await db_session.flush()
    r = json.loads((await run_tool(ctx, "get_budget_summary", {})).content)
    by_day = {x["day_id"]: x for x in r["daily_group"]}
    assert by_day[d1["id"]]["participants"] == 2
    assert by_day[d1["id"]]["budget_minor"] == 10000 and by_day[d1["id"]]["over_budget"] is False
    assert by_day[d2["id"]]["participants"] == 1
    assert by_day[d2["id"]]["budget_minor"] == 5000 and by_day[d2["id"]]["over_budget"] is True
    assert by_day[d2["id"]]["spent_minor"] == 7000


async def test_group_spend_skips_expenses_of_deleted_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    """Soft-deleting a day leaves its expenses; they get no (misleading 'day 1') entry."""
    from sqlalchemy import func

    from rumbo.assistant.tools import run_tool
    from rumbo.trips.models import Day

    ctx, trip, me, d1, d2 = await _tool_ctx(make_actor, db_session)
    trip.daily_budget_minor, trip.daily_budget_currency = 5000, trip.currency
    day = await db_session.get(Day, uuid.UUID(d2["id"]))
    assert day is not None
    day.deleted_at = func.now()
    db_session.add_all([_expense(trip, me, d1["id"], 1000), _expense(trip, me, d2["id"], 9000)])
    await db_session.flush()
    r = json.loads((await run_tool(ctx, "get_budget_summary", {})).content)
    assert [x["day_id"] for x in r["daily_group"]] == [d1["id"]]


async def _hotel(db, trip, starts, ends, type_="accommodation", tz="Europe/Lisbon"):  # type: ignore[no-untyped-def]
    from datetime import datetime

    from rumbo.bookings.models import Booking

    b = Booking(
        trip_id=trip.id,
        type=type_,
        provider="Hotel",
        starts_at=datetime.fromisoformat(starts),
        ends_at=datetime.fromisoformat(ends),
        timezone=tz,
    )
    db.add(b)
    await db.flush()
    return b


def _linked(trip, payer, day_id, amount, booking):  # type: ignore[no-untyped-def]
    e = _expense(trip, payer, day_id, amount)
    e.booking_id = booking.id
    return e


async def _spread_ctx(make_actor, db_session):  # type: ignore[no-untyped-def]
    from datetime import date

    ctx, trip, me, d1, d2 = await _tool_ctx(make_actor, db_session)
    trip.start_date, trip.end_date = date(2026, 11, 10), date(2026, 11, 12)
    trip.daily_budget_minor, trip.daily_budget_currency = 5000, trip.currency
    from rumbo.trips.models import Day

    day3 = Day(trip_id=trip.id, position=2)
    db_session.add(day3)
    await db_session.flush()
    return ctx, trip, me, d1, d2, str(day3.id)


async def _daily(ctx):  # type: ignore[no-untyped-def]
    from rumbo.assistant.tools import run_tool

    r = json.loads((await run_tool(ctx, "get_budget_summary", {})).content)
    return {x["day_id"]: x for x in r["daily_group"]}


async def test_multi_night_accommodation_expense_spreads_over_its_nights(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    # 10 Nov 15:00 -> 13 Nov 11:00 local = 3 nights (10, 11, 12 Nov)
    b = await _hotel(db_session, trip, "2026-11-10T15:00:00+00:00", "2026-11-13T11:00:00+00:00")
    db_session.add(_linked(trip, me, d1["id"], 30000, b))
    await db_session.flush()
    by_day = await _daily(ctx)
    assert [by_day[d]["spent_minor"] for d in (d1["id"], d2["id"], d3)] == [10000, 10000, 10000]
    assert all(by_day[d]["over_budget"] is True for d in (d1["id"], d2["id"], d3))  # 10000 > 5000


async def test_uneven_spread_puts_remainder_on_first_night(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    b = await _hotel(db_session, trip, "2026-11-10T15:00:00+00:00", "2026-11-13T11:00:00+00:00")
    db_session.add(_linked(trip, me, d1["id"], 10000, b))
    await db_session.flush()
    by_day = await _daily(ctx)
    assert [by_day[d]["spent_minor"] for d in (d1["id"], d2["id"], d3)] == [3334, 3333, 3333]
    assert not any(by_day[d]["over_budget"] for d in by_day)


async def test_one_night_and_unlinked_and_non_accommodation_expenses_stay_whole(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from datetime import date

    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    one = await _hotel(db_session, trip, "2026-11-10T15:00:00+00:00", "2026-11-11T09:00:00+00:00")
    train = await _hotel(
        db_session, trip, "2026-11-10T15:00:00+00:00", "2026-11-13T11:00:00+00:00", "train"
    )
    on_two = _linked(trip, me, d2["id"], 3000, train)
    on_two.spent_on = date(2026, 11, 11)
    on_three = _expense(trip, me, d3, 2000)
    on_three.spent_on = date(2026, 11, 12)
    db_session.add_all([_linked(trip, me, d1["id"], 4000, one), on_two, on_three])
    await db_session.flush()
    by_day = await _daily(ctx)
    assert by_day[d1["id"]]["spent_minor"] == 4000
    assert by_day[d2["id"]]["spent_minor"] == 3000
    assert by_day[d3]["spent_minor"] == 2000


async def test_whole_expense_counts_on_its_spent_on_day_not_day_id(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from datetime import date

    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    no_day = _expense(trip, me, d1["id"], 1000)
    no_day.day_id, no_day.spent_on = None, date(2026, 11, 11)  # trip day 2
    moved = _expense(trip, me, d1["id"], 2000)  # day_id says day 1, date says day 3
    moved.spent_on = date(2026, 11, 12)
    off_trip = _expense(trip, me, d1["id"], 4000)
    off_trip.spent_on = date(2026, 12, 25)
    db_session.add_all([no_day, moved, off_trip])
    await db_session.flush()
    by_day = await _daily(ctx)
    assert {k: v["spent_minor"] for k, v in by_day.items()} == {d2["id"]: 1000, d3: 2000}


async def test_deleted_booking_does_not_spread_its_expense(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy import func

    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    b = await _hotel(db_session, trip, "2026-11-10T15:00:00+00:00", "2026-11-13T11:00:00+00:00")
    b.deleted_at = func.now()
    db_session.add(_linked(trip, me, d1["id"], 30000, b))
    await db_session.flush()
    by_day = await _daily(ctx)
    assert {k: v["spent_minor"] for k, v in by_day.items()} == {d1["id"]: 30000}


async def test_nights_follow_the_booking_timezone_not_the_utc_date(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    # 10 Nov 23:30 UTC is already 11 Nov 00:30 in Berlin (+1): local nights are
    # 11 and 12 Nov, not 10 and 11 Nov.
    b = await _hotel(
        db_session,
        trip,
        "2026-11-10T23:30:00+00:00",
        "2026-11-13T08:00:00+00:00",
        tz="Europe/Berlin",
    )
    db_session.add(_linked(trip, me, d1["id"], 20000, b))
    await db_session.flush()
    by_day = await _daily(ctx)
    assert {k: v["spent_minor"] for k, v in by_day.items()} == {d2["id"]: 10000, d3: 10000}


async def test_nights_outside_the_trips_days_are_dropped(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    # 4 nights from 11 Nov: 11 and 12 Nov are trip days, 13 and 14 Nov are not.
    b = await _hotel(db_session, trip, "2026-11-11T15:00:00+00:00", "2026-11-15T11:00:00+00:00")
    db_session.add(_linked(trip, me, d1["id"], 40000, b))
    await db_session.flush()
    by_day = await _daily(ctx)
    assert {k: v["spent_minor"] for k, v in by_day.items()} == {d2["id"]: 10000, d3: 10000}


async def test_trip_without_start_date_counts_expense_whole_on_its_day_id(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from datetime import date

    ctx, trip, me, d1, d2, d3 = await _spread_ctx(make_actor, db_session)
    trip.start_date = None
    b = await _hotel(db_session, trip, "2026-11-10T15:00:00+00:00", "2026-11-13T11:00:00+00:00")
    linked = _linked(trip, me, d1["id"], 30000, b)  # a multi-night booking is not spread
    moved = _expense(trip, me, d2["id"], 2000)
    moved.spent_on = date(2026, 11, 10)  # the date says day 1, day_id says day 2
    db_session.add_all([linked, moved])
    await db_session.flush()
    by_day = await _daily(ctx)
    assert {k: v["spent_minor"] for k, v in by_day.items()} == {d1["id"]: 30000, d2["id"]: 2000}


async def test_daily_budget_in_another_currency_is_converted_with_the_stored_rate(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from datetime import date
    from decimal import Decimal

    from rumbo.assistant.tools import run_tool
    from rumbo.budget.models import FxRate

    db_session.add(FxRate(rate_date=date(2026, 11, 6), currency="USD", rate=Decimal("1.25")))
    ctx, trip, me, d1, _d2 = await _tool_ctx(make_actor, db_session)
    trip.daily_budget_minor, trip.daily_budget_currency = 5000, "USD"  # trip currency is EUR
    db_session.add(_expense(trip, me, d1["id"], 3000))
    await db_session.flush()
    r = json.loads((await run_tool(ctx, "get_budget_summary", {})).content)
    (day,) = r["daily_group"]
    assert day["budget_minor"] == 4000 and day["over_budget"] is False  # 50.00 USD = 40.00 EUR
    assert day["budget_approximate"] is True and day["budget_rate_date"] == "2026-11-06"


async def test_daily_budget_in_another_currency_without_a_rate_is_not_compared(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.assistant.tools import run_tool

    ctx, trip, me, d1, _d2 = await _tool_ctx(make_actor, db_session)
    trip.daily_budget_minor, trip.daily_budget_currency = 5000, "USD"
    db_session.add(_expense(trip, me, d1["id"], 3000))
    await db_session.flush()
    r = json.loads((await run_tool(ctx, "get_budget_summary", {})).content)
    assert r["daily_group"] == []
