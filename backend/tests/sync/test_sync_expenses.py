import uuid

from rumbo.budget.fx import get_rate_source
from tests.helpers.budget import OfflineSource
from tests.helpers.sync import _id, _two_user_trip, change, invite, pull, push, trip_change
from tests.helpers.sync import ids as row_ids


def expense_change(id: str, trip: str, uid: dict, base: int | None = None, **data):  # type: ignore[no-untyped-def,type-arg]
    body = {
        "trip_id": trip,
        "paid_by_user_id": uid["a"],
        "category": "food",
        "amount_minor": 1000,
        "currency": "EUR",
        "spent_on": "2027-05-01",
        "split_method": "equal",
        "shares": [{"user_id": uid["a"]}, {"user_id": uid["b"]}],
        **data,
    }
    return change("expenses", id, body, base)


async def test_expense_create_pull_carries_full_share_list(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    for actor in (a, b):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    e = _id()
    r = await push(a, expense_change(e, t, uid))
    assert r.status_code == 200, r.text
    result = r.json()["results"][0]
    assert result["status"] == "applied", result
    assert sorted(s["share_minor"] for s in result["row"]["shares"]) == [500, 500]
    for actor in (a, b):
        body = await pull(actor)
        assert row_ids(body["expenses"]) == {e}
        assert len(body["expenses"][0]["shares"]) == 2


async def test_share_change_bumps_expense_version_and_replaces_all(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    e = _id()
    await push(a, expense_change(e, t, uid))
    first = (await pull(a))["expenses"][0]
    # The test session is ONE database transaction, so every row's updated_at (= now()) is the
    # test's start time, while the pull cursor is the live clock: under load (> OVERLAP between
    # test start and here) the cursor would sit past the row and hide the change. Production
    # commits per push, so its cursor cannot (see test_sync_concurrency). Take the cursor from
    # the pulled row instead of the clock to keep this test independent of timing.
    cursor = first["updated_at"]
    r = await push(
        a,
        expense_change(
            e, t, uid, first["version"], shares=[{"user_id": uid["b"]}, {"user_id": uid["c"]}]
        ),
    )
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["version"] == first["version"] + 1
    assert {s["user_id"] for s in res["row"]["shares"]} == {uid["b"], uid["c"]}
    again = await pull(a, since=cursor)
    assert row_ids(again["expenses"]) == {e}


async def test_resending_pulled_row_is_a_noop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    e = _id()
    await push(a, expense_change(e, t, uid))
    row = (await pull(a))["expenses"][0]
    r = await push(a, change("expenses", e, {k: v for k, v in row.items()}, row["version"]))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["version"] == row["version"]


async def test_stale_version_conflicts_viewer_forbidden_delete_soft(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    c = await make_actor("c@example.com")
    for actor in (a, b, c):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    e = _id()
    await push(a, expense_change(e, t, uid))
    stale = await push(b, expense_change(e, t, uid, 99, note="x"))
    assert stale.json()["results"][0]["status"] == "conflict"
    viewer = await push(c, expense_change(_id(), t, uid))
    assert viewer.json()["results"][0]["status"] == "rejected"
    assert viewer.json()["results"][0]["code"] == "forbidden"
    d = await push(b, change("expenses", e, {}, 1, deleted=True))
    assert d.json()["results"][0]["status"] == "applied"
    row = d.json()["results"][0]["row"]
    assert row["deleted_at"] is not None and row["version"] == 2
    assert uuid.UUID(e)


async def test_invalid_split_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    r = await push(
        a,
        expense_change(
            _id(), t, uid, split_method="exact", shares=[{"user_id": uid["a"], "amount_minor": 1}]
        ),
    )
    res = r.json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid"


async def test_retried_create_with_shares_is_applied_without_version_bump(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    e = _id()
    first = (await push(a, expense_change(e, t, uid))).json()["results"][0]
    second = (await push(a, expense_change(e, t, uid))).json()["results"][0]
    assert first["status"] == "applied" and second["status"] == "applied", second
    assert second["row"]["version"] == first["row"]["version"]


async def test_update_resending_unchanged_input_shares_is_a_noop(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    e = _id()
    created = (await push(a, expense_change(e, t, uid))).json()["results"][0]["row"]
    r = await push(a, expense_change(e, t, uid, created["version"]))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["version"] == created["version"]


async def test_create_with_unknown_day_is_rejected_not_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    res = (await push(a, expense_change(_id(), t, uid, day_id=_id()))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid"


async def _created(a, t, uid, **kw):  # type: ignore[no-untyped-def]
    e = _id()
    row = (await push(a, expense_change(e, t, uid, **kw))).json()["results"][0]["row"]
    return e, row


async def test_update_equal_to_empty_shares_means_all_members(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    e, row = await _created(a, t, uid)
    assert len(row["shares"]) == 2
    res = (await push(a, expense_change(e, t, uid, row["version"], shares=[]))).json()["results"][0]
    assert res["status"] == "applied", res
    assert len(res["row"]["shares"]) == 3
    assert res["row"]["version"] == row["version"] + 1


async def test_update_exact_amounts_change_at_same_total_foreign_currency(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from datetime import date
    from decimal import Decimal

    from rumbo.budget.models import FxRate

    db_session.add(FxRate(rate_date=date(2026, 11, 6), currency="USD", rate=Decimal("1.10")))
    await db_session.flush()
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource

    # trip currency is the owner's EUR; spend in USD
    def exact(x: int, y: int) -> list[dict]:  # type: ignore[type-arg]
        return [
            {"user_id": uid["a"], "amount_minor": x},
            {"user_id": uid["b"], "amount_minor": y},
        ]

    e, row = await _created(a, t, uid, currency="USD", split_method="exact", shares=exact(600, 400))
    assert row["amount_trip_minor"] == 909
    # 909 * 60% = 545.4, 909 * 40% = 363.6 -> floors 545/363, leftover cent to the payer
    assert {s["user_id"]: s["share_minor"] for s in row["shares"]} == {
        uid["a"]: 546,
        uid["b"]: 363,
    }
    res = (
        await push(
            a,
            expense_change(
                e,
                t,
                uid,
                row["version"],
                currency="USD",
                split_method="exact",
                shares=exact(500, 500),
            ),
        )
    ).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["version"] == row["version"] + 1
    amounts = {s["user_id"]: s["share_minor"] for s in res["row"]["shares"]}
    # 1000 USD-cents / 1.10 per EUR = 909.09 -> 909 EUR-cents; 50/50 leaves 1 cent to the payer
    assert res["row"]["amount_trip_minor"] == 909
    assert amounts == {uid["a"]: 455, uid["b"]: 454}


async def test_update_method_change_with_same_members_is_not_dropped(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    e, row = await _created(a, t, uid)
    shares = [
        {"user_id": uid["a"], "amount_minor": 900},
        {"user_id": uid["b"], "amount_minor": 100},
    ]
    res = (
        await push(
            a, expense_change(e, t, uid, row["version"], split_method="exact", shares=shares)
        )
    ).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["split_method"] == "exact"
    assert {s["share_minor"] for s in res["row"]["shares"]} == {900, 100}


async def test_update_exact_amount_change_with_scaled_shares_is_applied(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource

    def exact(x: int, y: int) -> list[dict]:  # type: ignore[type-arg]
        return [
            {"user_id": uid["a"], "amount_minor": x},
            {"user_id": uid["b"], "amount_minor": y},
        ]

    e, row = await _created(a, t, uid, split_method="exact", shares=exact(600, 400))
    res = (
        await push(
            a,
            expense_change(
                e,
                t,
                uid,
                row["version"],
                amount_minor=2000,
                split_method="exact",
                shares=exact(1200, 800),
            ),
        )
    ).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["amount_trip_minor"] == 2000
    amounts = {s["user_id"]: s["share_minor"] for s in res["row"]["shares"]}
    assert amounts == {uid["a"]: 1200, uid["b"]: 800}


async def test_foreign_booking_id_is_rejected_cleanly(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    other = await make_actor("z@example.com")
    ot = _id()
    assert (await push(other, trip_change(ot))).status_code == 200
    booking = (await other.post(f"/api/trips/{ot}/bookings", {"type": "accommodation"})).json()
    r = await push(a, expense_change(_id(), t, uid, booking_id=booking["id"]))
    res = r.json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_unknown_currency_is_rejected_with_its_code_not_500(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    r = await push(a, expense_change(_id(), t, uid, currency="AED"))
    assert r.status_code == 200, r.text
    res = r.json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "UNKNOWN_CURRENCY", res


async def test_second_expense_for_one_booking_is_rejected_and_retry_is_a_noop(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    for actor in (a, b):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    booking = (await a.post(f"/api/trips/{t}/bookings", {"type": "accommodation"})).json()["id"]
    e1, e2 = _id(), _id()
    first = (await push(a, expense_change(e1, t, uid, booking_id=booking))).json()["results"][0]
    assert first["status"] == "applied", first
    second = (await push(b, expense_change(e2, t, uid, booking_id=booking))).json()["results"][0]
    assert second["status"] == "rejected" and second["code"] == "booking_expense_exists", second
    # A retry of the first create is still a no-op.
    again = (await push(a, expense_change(e1, t, uid, booking_id=booking))).json()["results"][0]
    assert again["status"] == "applied", again
    body = await pull(a)
    assert row_ids(body["expenses"]) == {e1}
    # After the first is deleted, the booking is free again.
    version = first["row"]["version"]
    gone = (await push(a, change("expenses", e1, {}, version, deleted=True))).json()["results"][0]
    assert gone["status"] == "applied", gone
    third = (await push(b, expense_change(_id(), t, uid, booking_id=booking))).json()["results"][0]
    assert third["status"] == "applied", third


async def test_update_moving_onto_a_booking_with_a_live_expense_is_rejected(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    for actor in (a, b):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    booking = (await a.post(f"/api/trips/{t}/bookings", {"type": "accommodation"})).json()["id"]
    e1, e2 = _id(), _id()
    first = (await push(a, expense_change(e1, t, uid, booking_id=booking))).json()["results"][0]
    assert first["status"] == "applied", first
    free = (await push(b, expense_change(e2, t, uid))).json()["results"][0]
    assert free["status"] == "applied", free
    version = free["row"]["version"]
    moved = (await push(b, change("expenses", e2, {"booking_id": booking}, version))).json()[
        "results"
    ][0]
    assert moved["status"] == "rejected" and moved["code"] == "booking_expense_exists", moved
    # The rejected update changed nothing: e2 stays unlinked at its version.
    rows = {r["id"]: r for r in (await pull(a))["expenses"]}
    assert rows[e2]["booking_id"] is None and rows[e2]["version"] == version
    # Once the first expense is deleted, the same update goes through.
    gone = (
        await push(a, change("expenses", e1, {}, first["row"]["version"], deleted=True))
    ).json()["results"][0]
    assert gone["status"] == "applied", gone
    ok = (await push(b, change("expenses", e2, {"booking_id": booking}, version))).json()[
        "results"
    ][0]
    assert ok["status"] == "applied" and ok["row"]["booking_id"] == booking, ok


async def test_coded_409_from_a_create_handler_keeps_its_code(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.common.errors import CodedHTTPException

    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource

    async def refuse(*args, **kwargs):  # type: ignore[no-untyped-def]
        raise CodedHTTPException(409, "some_future_code", "Refused for a coded reason")

    monkeypatch.setattr("rumbo.sync.tables.budget.create_expense", refuse)
    e = _id()
    res = (await push(a, expense_change(e, t, uid))).json()["results"][0]
    assert res["status"] == "rejected", res
    assert res["code"] == "some_future_code", res
    assert res["message"] == "Refused for a coded reason", res


async def test_coded_409_with_a_concurrent_create_of_the_same_id_is_judged_as_existing(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.budget import service as budget_service
    from rumbo.common.errors import CodedHTTPException

    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    original = budget_service.create_expense

    async def lose_race(*args, **kwargs):  # type: ignore[no-untyped-def]
        await original(*args, **kwargs)  # the "other request" wins and commits the id
        raise CodedHTTPException(409, "some_future_code", "late")

    monkeypatch.setattr("rumbo.sync.tables.budget.create_expense", lose_race)
    e = _id()
    res = (await push(a, expense_change(e, t, uid))).json()["results"][0]
    # The same user's identical create: a no-op retry, not the handler's code.
    assert res["status"] == "applied", res


async def _idr_trip(make_actor, db_session):  # type: ignore[no-untyped-def]
    from datetime import date
    from decimal import Decimal

    from rumbo.budget.models import FxRate

    db_session.add(FxRate(rate_date=date(2026, 11, 6), currency="IDR", rate=Decimal("19000")))
    await db_session.flush()
    a = await make_actor("a@example.com")
    await make_actor("b@example.com")
    t = _id()
    r = await push(a, trip_change(t, currency="IDR"))
    assert r.status_code == 200, r.text
    from sqlalchemy import select

    from rumbo.auth.models import User

    uid = {
        k: str(await db_session.scalar(select(User.id).where(User.email == f"{k}@example.com")))
        for k in "ab"
    }
    await invite(a, t, "b@example.com", "editor")
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    return a, t, uid


async def test_converted_amount_over_int4_is_rejected_with_its_code_and_other_changes_apply(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, uid = await _idr_trip(make_actor, db_session)
    big, ok = _id(), _id()
    # EUR 1,200 * 19,000 IDR/EUR = 2.28e9 minor units, over 2,147,483,647.
    r = await push(
        a,
        expense_change(big, t, uid, amount_minor=120_000, currency="EUR"),
        expense_change(ok, t, uid, amount_minor=100_000, currency="EUR"),
    )
    assert r.status_code == 200, r.text
    first, second = r.json()["results"]
    assert first["status"] == "rejected" and first["code"] == "AMOUNT_TOO_LARGE", first
    assert second["status"] == "applied", second
    assert row_ids((await pull(a))["expenses"]) == {ok}


async def test_share_amounts_and_total_at_the_int4_edge(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, uid = await _idr_trip(make_actor, db_session)
    # 2,147,483,647 / 19,000 is 113,025 EUR cents: 113,025 * 19,000 = 2,147,475,000 fits.
    fits, over = _id(), _id()
    r = await push(
        a,
        expense_change(fits, t, uid, amount_minor=113_025, currency="EUR"),
        expense_change(over, t, uid, amount_minor=113_026, currency="EUR"),
    )
    first, second = r.json()["results"]
    assert first["status"] == "applied", first
    assert second["status"] == "rejected" and second["code"] == "AMOUNT_TOO_LARGE", second


async def test_native_amount_of_25_million_idr_is_refused_not_500(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, uid = await _idr_trip(make_actor, db_session)
    r = await push(
        a,
        expense_change(_id(), t, uid, amount_minor=2_500_000_000, currency="IDR"),
        expense_change(_id(), t, uid, amount_minor=2_000_000_000, currency="IDR"),
    )
    assert r.status_code == 200, r.text
    first, second = r.json()["results"]
    assert first["status"] == "rejected", first
    assert second["status"] == "applied", second
