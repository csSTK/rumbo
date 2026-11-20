# ruff: noqa: S608  (test-only SQL built from fixed letters)
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.budget.fx import get_rate_source
from tests.helpers.budget import OfflineSource, _body

NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def test_create_defaults_currency_to_owner_home_currency(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await db_session.execute(
        text("UPDATE users SET home_currency = 'GBP' WHERE email = 'a@example.com'")
    )
    await db_session.commit()
    r = await a.post("/api/trips", NEW)
    assert r.status_code == 201, r.text
    assert r.json()["currency"] == "GBP"
    assert (await a.get(f"/api/trips/{r.json()['id']}")).json()["currency"] == "GBP"


async def test_create_accepts_explicit_currency_and_rejects_unknown(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.post("/api/trips", {**NEW, "currency": "USD"})
    assert r.json()["currency"] == "USD"
    assert (await a.post("/api/trips", {**NEW, "currency": "XXQ"})).status_code == 422


async def test_currency_changes_freely_without_expenses_or_settlements(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = (await a.post("/api/trips", NEW)).json()["id"]
    r = await a.patch(f"/api/trips/{t}", {"currency": "USD"})
    assert r.status_code == 200, r.text
    assert r.json()["currency"] == "USD"


async def test_currency_change_is_409_once_expenses_exist(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    t = (await a.post("/api/trips", NEW)).json()["id"]
    assert (await a.post(f"/api/trips/{t}/expenses", _body())).status_code == 201
    assert (await a.patch(f"/api/trips/{t}", {"currency": "USD"})).status_code == 409
    assert (await a.get(f"/api/trips/{t}")).json()["currency"] == "EUR"
    # Sending the unchanged value is not a change.
    assert (await a.patch(f"/api/trips/{t}", {"currency": "EUR"})).status_code == 200


async def test_currency_change_is_409_once_settlements_exist(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t = (await a.post("/api/trips", NEW)).json()["id"]
    assert (await a.invite(t, "b@example.com", "editor")).status_code == 201
    ids = {
        k: (
            await db_session.execute(text(f"SELECT id FROM users WHERE email = '{k}@example.com'"))
        ).scalar_one()
        for k in "ab"
    }
    r = await a.post(
        f"/api/trips/{t}/settlements",
        {
            "from_user_id": str(ids["a"]),
            "to_user_id": str(ids["b"]),
            "amount_minor": 500,
            "settled_on": "2027-05-02",
        },
    )
    assert r.status_code == 201, r.text
    assert (await a.patch(f"/api/trips/{t}", {"currency": "USD"})).status_code == 409
    assert b is not None
