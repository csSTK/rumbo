import uuid

from sqlalchemy import func, select

from rumbo.assistant.models import ChatMessage
from rumbo.trips.models import TripMember
from tests.assistant.test_budget_tools import _member, _propose
from tests.assistant.test_checklist_tool import _propose as _propose_items
from tests.helpers.assistant import setup_chat


async def _display(db, card):  # type: ignore[no-untyped-def]
    msg = await db.get(ChatMessage, uuid.UUID(card["message_id"]))
    assert msg is not None and msg.proposal is not None
    return msg.proposal["display"][0]["params"]


async def test_exact_split_display_names_each_member_with_amount_day_and_note(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    me = str(await db_session.scalar(select(TripMember.user_id)))
    ana = await _member(db_session, tid, "editor")
    card = await _propose(
        a,
        llm,
        sid,
        day_id=d1["id"],
        note="Tapas",
        split_method="exact",
        shares=[
            {"user_id": me, "amount_minor": 4000},
            {"user_id": str(ana.id), "amount_minor": 250},
        ],
    )
    assert card is not None
    params = await _display(db_session, card)
    assert params["split"] == "exact"
    assert params["note"] == "Tapas"
    assert params["day"] == 1
    shares = {s["user_id"]: s for s in params["shares"]}
    assert shares[me]["amount"] == "40.00"
    assert shares[str(ana.id)]["amount"] == "2.50" and shares[str(ana.id)]["name"] == "Ana"


async def test_equal_split_without_shares_lists_every_member(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    ana = await _member(db_session, tid, "editor")
    card = await _propose(a, llm, sid, split_method="equal")
    assert card is not None
    params = await _display(db_session, card)
    assert str(ana.id) in {s["user_id"] for s in params["shares"]}
    assert len(params["shares"]) == 2


async def test_checklist_display_carries_every_item(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    titles = [f"Item {i}" for i in range(12)]
    card = await _propose_items(a, llm, sid, [{"title": t} for t in titles])
    assert card is not None
    params = await _display(db_session, card)
    assert [i["title"] for i in params["items"]] == titles


async def test_foreign_share_or_day_is_rejected_without_display(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    stranger = str(uuid.uuid4())
    assert await _propose(a, llm, sid, split_method="equal", shares=[{"user_id": stranger}]) is None
    assert await _propose(a, llm, sid, day_id=stranger) is None
    count = await db_session.scalar(
        select(func.count()).select_from(ChatMessage).where(ChatMessage.proposal.is_not(None))
    )
    assert count == 0


async def test_display_carries_user_ids_and_no_placeholder_for_unnamed_members(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    me = await db_session.scalar(select(TripMember.user_id))
    ana = await _member(db_session, tid, "editor")
    ana.display_name = ""
    await db_session.commit()
    card = await _propose(a, llm, sid, split_method="equal", paid_by_user_id=str(ana.id))
    assert card is not None
    params = await _display(db_session, card)
    assert params["payer_id"] == str(ana.id)
    assert "payer" not in params
    shares = {s["user_id"]: s for s in params["shares"]}
    assert str(me) in shares and str(ana.id) in shares
    assert "name" not in shares[str(ana.id)]
    assert "Member" not in str(card["ops"][0]["label"])
    assert "paid by" not in card["ops"][0]["label"]
