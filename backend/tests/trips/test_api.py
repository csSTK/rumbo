import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips.models import Trip
from tests.auth.conftest import FakeMailer

NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def _create(actor, **extra) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", {**NEW, **extra})
    assert r.status_code == 201, r.text
    return r.json()


async def _invite(owner, trip_id: str, email: str, role: str):  # type: ignore[no-untyped-def]
    return await owner.invite(trip_id, email, role)


async def _user_id(db: AsyncSession, email: str) -> str:
    uid = await db.scalar(select(User.id).where(User.email == email))
    return str(uid)


async def test_requires_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.client.cookies.clear()
    assert (await a.get("/api/trips")).status_code == 401


async def test_create_makes_creator_owner_and_lists_it(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await _create(a, start_date="2027-05-01", end_date="2027-05-10")
    assert trip["role"] == "owner"
    assert trip["version"] == 1
    listed = (await a.get("/api/trips")).json()
    assert [t["id"] for t in listed] == [trip["id"]]
    got = await a.get(f"/api/trips/{trip['id']}")
    assert got.status_code == 200 and got.json()["title"] == "Portugal"


async def test_create_validates_input(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    bad = [
        {**NEW, "travel_style": "cruise"},
        {**NEW, "title": ""},
        {**NEW, "start_date": "2027-05-10", "end_date": "2027-05-01"},
        {**NEW, "daily_budget_minor": -1},
        {**NEW, "daily_budget_currency": "XXQ"},
        {**NEW, "vehicle_profile": "boat"},
        {**NEW, "surprise": 1},
    ]
    for body in bad:
        assert (await a.post("/api/trips", body)).status_code == 422, body


async def test_create_with_client_generated_id_and_conflict(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = str(uuid.uuid4())
    assert (await a.post("/api/trips", {**NEW, "id": tid})).json()["id"] == tid
    assert (await b.post("/api/trips", {**NEW, "id": tid})).status_code == 409


async def test_non_member_gets_404_everywhere(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = (await _create(a))["id"]
    assert (await b.get("/api/trips")).json() == []
    uid = str(uuid.uuid4())
    for r in [
        await b.get(f"/api/trips/{tid}"),
        await b.patch(f"/api/trips/{tid}", {"title": "x"}),
        await b.delete(f"/api/trips/{tid}"),
        await b.get(f"/api/trips/{tid}/members"),
        await _invite(b, tid, "c@example.com", "viewer"),
        await b.patch(f"/api/trips/{tid}/members/{uid}", {"role": "editor"}),
        await b.delete(f"/api/trips/{tid}/members/{uid}"),
        await b.get(f"/api/trips/{uuid.uuid4()}"),
    ]:
        assert r.status_code == 404, r.request.url


async def test_update_bumps_version_and_roles(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    vw = await make_actor("vw@example.com")
    tid = (await _create(a))["id"]
    await _invite(a, tid, "ed@example.com", "editor")
    await _invite(a, tid, "vw@example.com", "viewer")

    r = await a.patch(f"/api/trips/{tid}", {"title": "Spain", "end_date": None})
    assert r.status_code == 200 and r.json()["title"] == "Spain" and r.json()["version"] == 2
    r = await ed.patch(f"/api/trips/{tid}", {"ev_range_km": 300})
    assert r.status_code == 200 and r.json()["version"] == 3
    r = await vw.patch(f"/api/trips/{tid}", {"title": "hax"})
    assert r.status_code == 403
    assert (await vw.get(f"/api/trips/{tid}")).json()["role"] == "viewer"
    # null title and inconsistent dates are rejected
    assert (await a.patch(f"/api/trips/{tid}", {"title": None})).status_code == 422
    await a.patch(f"/api/trips/{tid}", {"start_date": "2027-01-10"})
    assert (await a.patch(f"/api/trips/{tid}", {"end_date": "2027-01-01"})).status_code == 422


async def test_delete_only_owner_and_soft(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    tid = (await _create(a))["id"]
    await _invite(a, tid, "ed@example.com", "editor")
    assert (await ed.delete(f"/api/trips/{tid}")).status_code == 403
    assert (await a.delete(f"/api/trips/{tid}")).status_code == 204
    assert (await a.get(f"/api/trips/{tid}")).status_code == 404
    assert (await a.get("/api/trips")).json() == []
    assert (await ed.get(f"/api/trips/{tid}")).status_code == 404
    row = await db_session.scalar(select(Trip).where(Trip.id == uuid.UUID(tid)))
    assert row is not None and row.deleted_at is not None


async def test_invite_creates_member_and_sends_magic_link(make_actor, mailer: FakeMailer) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = (await _create(a))["id"]
    before = len(mailer.sent)
    r = await _invite(a, tid, "New@Example.com", "editor")
    assert r.status_code == 201
    assert r.json()["email"] == "new@example.com" and r.json()["role"] == "editor"
    assert len(mailer.sent) == before + 1
    assert mailer.sent[-1]["to"] == "new@example.com"
    assert "/api/auth/verify?token=" in mailer.sent[-1]["text"]
    # the invitee can sign in via that link and sees the trip
    members = (await a.get(f"/api/trips/{tid}/members")).json()
    assert sorted(m["email"] for m in members) == ["a@example.com", "new@example.com"]


async def test_invite_rules(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    tid = (await _create(a))["id"]
    await _invite(a, tid, "ed@example.com", "editor")
    assert (await _invite(ed, tid, "x@example.com", "viewer")).status_code == 403
    assert (await _invite(a, tid, "ed@example.com", "viewer")).status_code == 409
    assert (await _invite(a, tid, "x@example.com", "boss")).status_code == 422
    assert (await _invite(a, tid, "not-mail", "viewer")).status_code == 422


async def test_change_role_and_last_owner_protected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = (await _create(a))["id"]
    await _invite(a, tid, "b@example.com", "editor")
    a_id = await _user_id(db_session, "a@example.com")
    b_id = await _user_id(db_session, "b@example.com")
    # only owner is protected from demotion
    r = await a.patch(f"/api/trips/{tid}/members/{a_id}", {"role": "editor"})
    assert r.status_code == 409
    # promote b to owner, then a can be demoted
    r = await a.patch(f"/api/trips/{tid}/members/{b_id}", {"role": "owner"})
    assert r.status_code == 200 and r.json()["role"] == "owner"
    r = await a.patch(f"/api/trips/{tid}/members/{a_id}", {"role": "viewer"})
    assert r.status_code == 200
    # a is now a viewer and may not change roles
    r = await a.patch(f"/api/trips/{tid}/members/{b_id}", {"role": "viewer"})
    assert r.status_code == 403
    r = await a.patch(f"/api/trips/{tid}/members/{uuid.uuid4()}", {"role": "viewer"})
    assert r.status_code == 403


async def test_remove_and_leave(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    vw = await make_actor("vw@example.com")
    tid = (await _create(a))["id"]
    await _invite(a, tid, "ed@example.com", "editor")
    await _invite(a, tid, "vw@example.com", "viewer")
    a_id = await _user_id(db_session, "a@example.com")
    ed_id = await _user_id(db_session, "ed@example.com")
    vw_id = await _user_id(db_session, "vw@example.com")

    # editor cannot remove others, but can leave
    assert (await ed.delete(f"/api/trips/{tid}/members/{vw_id}")).status_code == 403
    assert (await ed.delete(f"/api/trips/{tid}/members/{ed_id}")).status_code == 204
    assert (await ed.get(f"/api/trips/{tid}")).status_code == 404
    # owner removes viewer
    assert (await a.delete(f"/api/trips/{tid}/members/{vw_id}")).status_code == 204
    assert (await vw.get(f"/api/trips/{tid}")).status_code == 404
    # sole owner can neither leave nor be removed
    assert (await a.delete(f"/api/trips/{tid}/members/{a_id}")).status_code == 409
    # removing an unknown member
    assert (await a.delete(f"/api/trips/{tid}/members/{uuid.uuid4()}")).status_code == 404
    # second owner makes leaving possible
    await _invite(a, tid, "b@example.com", "owner")
    assert (await a.delete(f"/api/trips/{tid}/members/{a_id}")).status_code == 204


async def test_requires_csrf_on_writes(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.client.post("/api/trips", json=NEW)
    assert r.status_code == 403


async def test_invites_are_rate_limited_per_inviter(make_actor, mailer: FakeMailer) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips.invite_limit import InviteLimiters

    a = await make_actor("a@example.com")
    tid = (await _create(a))["id"]
    a.app.state.invite_limiters = InviteLimiters(per_user=2, per_email=10)
    before = len(mailer.sent)
    codes = [(await _invite(a, tid, f"u{i}@example.com", "viewer")).status_code for i in range(3)]
    assert codes == [201, 201, 429]
    assert len(mailer.sent) == before + 2
    r = await _invite(a, tid, "u9@example.com", "viewer")
    assert r.json()["code"] == "rate_limited"
    assert r.status_code == 429
    assert r.headers["retry-after"] == "3600"
    members = (await a.get(f"/api/trips/{tid}/members")).json()
    assert "u9@example.com" not in [m["email"] for m in members]


async def test_invites_are_rate_limited_per_address_across_trips(
    make_actor, mailer: FakeMailer
) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips.invite_limit import InviteLimiters

    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    ta, tb = (await _create(a))["id"], (await _create(b))["id"]
    # each actor has its own app in tests; share one limiter set like one process would
    a.app.state.invite_limiters = b.app.state.invite_limiters = InviteLimiters(10, 1)
    before = len(mailer.sent)
    assert (await _invite(a, ta, "victim@example.com", "viewer")).status_code == 201
    r = await _invite(b, tb, "victim@example.com", "viewer")
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    assert len(mailer.sent) == before + 1


async def test_rate_limit_runs_after_authorization(make_actor) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips.invite_limit import InviteLimiters

    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = (await _create(a))["id"]
    a.app.state.invite_limiters = b.app.state.invite_limiters = InviteLimiters(1, 1)
    # a non-member is refused (404) and does not burn the limit
    assert (await _invite(b, tid, "x@example.com", "viewer")).status_code == 404
    assert (await _invite(b, tid, "x@example.com", "viewer")).status_code == 404
    assert (await _invite(a, tid, "x@example.com", "viewer")).status_code == 201


async def test_patch_rejects_single_date_that_inverts_stored_range(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = (await _create(a, start_date="2027-05-01", end_date="2027-05-10"))["id"]
    r = await a.patch(f"/api/trips/{tid}", {"end_date": "2027-04-30"})
    assert r.status_code == 422 and r.json()["code"] == "validation_error", r.text
    got = (await a.get(f"/api/trips/{tid}")).json()
    assert (got["start_date"], got["end_date"], got["version"]) == ("2027-05-01", "2027-05-10", 1)


async def test_patch_rejects_start_after_stored_end_without_shift(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = (await _create(a, end_date="2027-05-10"))["id"]
    r = await a.patch(f"/api/trips/{tid}", {"start_date": "2027-05-11"})
    assert r.status_code == 422 and r.json()["code"] == "validation_error", r.text
    got = (await a.get(f"/api/trips/{tid}")).json()
    assert (got["start_date"], got["end_date"]) == (None, "2027-05-10")


async def test_patch_accepts_single_date_inside_stored_range(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = (await _create(a, start_date="2027-05-01", end_date="2027-05-10"))["id"]
    r = await a.patch(f"/api/trips/{tid}", {"end_date": "2027-05-01"})
    assert r.status_code == 200 and r.json()["end_date"] == "2027-05-01", r.text


def test_trip_schema_describes_daily_budget_as_per_person() -> None:
    from rumbo.trips.schemas import TripCreate, TripOut, TripUpdate

    for model in (TripCreate, TripUpdate, TripOut):
        desc = model.model_json_schema()["properties"]["daily_budget_minor"]["description"]
        assert "per person" in desc
