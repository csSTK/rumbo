"""An unexpected error in one pushed change stays with that change; the others are applied."""

import logging

from sqlalchemy import text

from rumbo.sync import service
from tests.helpers.sync import _id, _two_user_trip, push
from tests.sync.test_sync_wishlist import _cached, item


async def test_a_database_error_in_one_change_does_not_fail_the_batch(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch, caplog
) -> None:
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    bad, before, after = _id(), _id(), _id()
    real = service._apply

    async def flaky(ctx, change):  # type: ignore[no-untyped-def]
        if str(change.id) == bad:
            # A real write first, then a real database error (int4 overflow): the transaction is
            # aborted, so only a rollback makes the session usable for the next change.
            await ctx.db.execute(text("update trips set title = 'dirty' where id = :t"), {"t": t})
            await ctx.db.execute(text("select (2147483647 + :n)::int"), {"n": 1})
        return await real(ctx, change)

    monkeypatch.setattr(service, "_apply", flaky)
    caplog.set_level(logging.ERROR)
    r = await push(
        a,
        item(before, t, place, note="first"),
        item(bad, t, place, note="secret-note-text"),
        item(after, t, place, note="last"),
    )
    assert r.status_code == 200, r.text
    res = r.json()["results"]
    assert [x["status"] for x in res] == ["applied", "rejected", "applied"]
    assert res[1]["code"] == "internal_error"
    assert "secret-note-text" not in r.text
    assert "secret-note-text" not in caplog.text
    assert "DBAPIError" in caplog.text or "DataError" in caplog.text
    title = await db_session.scalar(text("select title from trips where id = :t"), {"t": t})
    assert title != "dirty"
    stored = (
        (
            await db_session.execute(
                text("select id::text from wishlist_items where trip_id = :t"), {"t": t}
            )
        )
        .scalars()
        .all()
    )
    assert sorted(stored) == sorted([before, after])


async def test_a_plain_exception_is_contained_too(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    bad, good = _id(), _id()
    real = service._apply

    async def flaky(ctx, change):  # type: ignore[no-untyped-def]
        if str(change.id) == bad:
            raise ZeroDivisionError("boom")
        return await real(ctx, change)

    monkeypatch.setattr(service, "_apply", flaky)
    r = await push(a, item(bad, t, place), item(good, t, place))
    res = r.json()["results"]
    assert [x["status"] for x in res] == ["rejected", "applied"]
    assert res[0]["code"] == "internal_error"
