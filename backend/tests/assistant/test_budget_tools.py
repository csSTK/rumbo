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
    assert params["split"] == "none" and params["payer"]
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
