"""Budget test helpers: offline FX source, trip setup with four actors and expense bodies."""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.budget.fx import get_rate_source
from rumbo.integrations.fx import DailyRates, FxFetchError

SPENT = "2027-05-01"


class OfflineSource:
    """The ECB is never reached: conversion uses the seeded cache."""

    async def fetch_history(self) -> list[DailyRates]:
        raise FxFetchError("offline")

    async def fetch_daily(self) -> DailyRates:
        raise FxFetchError("offline")


async def _setup(make_actor, db: AsyncSession, **trip):  # type: ignore[no-untyped-def]
    """Owner a (editor-level), editor b, viewer c, outsider d; returns actors, ids and trip."""
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    c = await make_actor("c@example.com")
    d = await make_actor("d@example.com")
    for actor in (a, b, c, d):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    r = await a.post("/api/trips", {"title": "Portugal", "travel_style": "road_trip", **trip})
    assert r.status_code == 201, r.text
    trip_id = r.json()["id"]
    for email, role in (("b@example.com", "editor"), ("c@example.com", "viewer")):
        r = await a.invite(trip_id, email, role)
        assert r.status_code == 201, r.text
    ids = {}
    for key, email in (("a", "a@example.com"), ("b", "b@example.com"), ("c", "c@example.com")):
        ids[key] = str(await db.scalar(select(User.id).where(User.email == email)))
    return a, b, c, d, ids, trip_id


def _body(paid_by: str | None = None, **extra) -> dict:  # type: ignore[no-untyped-def,type-arg]
    body = {
        "category": "food",
        "amount_minor": 1000,
        "currency": "EUR",
        "spent_on": SPENT,
        "split_method": "none",
        **extra,
    }
    if paid_by:
        body["paid_by_user_id"] = paid_by
    return body
