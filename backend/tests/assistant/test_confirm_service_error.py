"""A 5xx service error on confirm keeps the proposal pending; only a 4xx means it is stale."""

import uuid
from datetime import date
from decimal import Decimal

from fastapi import HTTPException

from rumbo.assistant import apply
from rumbo.assistant.models import ChatMessage
from rumbo.budget.models import FxRate
from tests.assistant.test_budget_tools import _expenses, _propose
from tests.helpers.assistant import setup_chat, store_proposal


async def test_confirm_keeps_proposal_pending_when_rates_are_unavailable(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, monkeypatch
) -> None:
    a, tid, d1, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    card = await _propose(a, llm, sid, day_id=d1["id"], currency="USD")
    assert card is not None
    url = f"/api/chat-messages/{card['message_id']}/confirm"

    r = await a.post(url)  # no cached rates and the ECB is unreachable
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "FX_RATE_UNAVAILABLE"
    db_session.expire_all()
    msg = await db_session.get(ChatMessage, uuid.UUID(card["message_id"]))
    assert msg is not None and msg.proposal_status == "pending"
    assert await _expenses(db_session, tid) == []

    # Seed the cache instead of retrying the fetch: in production the failed fetch claims a
    # 6-hour retry slot (committed in its own session), so a retry inside it would 503 again.
    db_session.add(FxRate(rate_date=date(2026, 11, 10), currency="USD", rate=Decimal("1.0912")))
    await db_session.commit()
    r = await a.post(url)
    assert r.status_code == 200, r.text
    assert len(await _expenses(db_session, tid)) == 1


async def test_5xx_on_the_second_op_applies_nothing_and_keeps_the_proposal_pending(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, monkeypatch
) -> None:
    a, tid, d1, d2, s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    ops = [
        {"op": "rename_day", "day_id": d1["id"], "title": "First"},
        {"op": "rename_day", "day_id": d2["id"], "title": "Second"},
    ]
    mid = await store_proposal(db_session, sid, ops)
    original = apply.itinerary_service.update_day
    calls: list[int] = []

    async def failing_second(*args, **kwargs):  # type: ignore[no-untyped-def]
        calls.append(1)
        if len(calls) == 2:  # no real 5xx path exists for a rename; this is the narrowest seam
            raise HTTPException(503, "Service down")
        return await original(*args, **kwargs)

    monkeypatch.setattr(apply.itinerary_service, "update_day", failing_second)
    r = await a.post(f"/api/chat-messages/{mid}/confirm")
    assert r.status_code == 503, r.text
    assert len(calls) == 2
    db_session.expire_all()
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    assert msg is not None and msg.proposal_status == "pending" and msg.proposal_applied is None
    titles = [d["title"] for d in (await a.get(f"/api/trips/{tid}/days")).json()]
    assert "First" not in titles and "Second" not in titles
