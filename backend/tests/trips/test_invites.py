import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import TripInvite, TripMember
from tests.auth.conftest import FakeMailer

NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def _trip(actor) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", NEW)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _invite(owner, trip_id: str, email: str, role: str = "editor"):  # type: ignore[no-untyped-def]
    return await owner.post(f"/api/trips/{trip_id}/members", {"email": email, "role": role})


async def _members(db: AsyncSession, trip_id: str) -> int:
    rows = await db.scalars(select(TripMember).where(TripMember.trip_id == uuid.UUID(trip_id)))
    return len(rows.all())


async def test_invite_creates_pending_invite_and_no_membership(  # type: ignore[no-untyped-def]
    make_actor, db_session, mailer: FakeMailer
) -> None:
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    before = len(mailer.sent)
    r = await _invite(a, tid, "New@Example.com", "editor")
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["email"] == "new@example.com" and body["role"] == "editor"
    assert body["status"] == "pending"
    assert "user_id" not in body and "display_name" not in body
    assert await _members(db_session, tid) == 1
    assert len(mailer.sent) == before + 1 and mailer.sent[-1]["to"] == "new@example.com"
    members = (await a.get(f"/api/trips/{tid}/members")).json()
    assert [m["email"] for m in members] == ["a@example.com"]


async def test_invite_response_is_identical_for_known_and_unknown_addresses(  # type: ignore[no-untyped-def]
    make_actor,
) -> None:
    a = await make_actor("a@example.com")
    await make_actor("known@example.com")
    tid = await _trip(a)
    known = (await _invite(a, tid, "known@example.com", "viewer")).json()
    unknown = (await _invite(a, tid, "stranger@example.com", "viewer")).json()
    assert set(known) == set(unknown)
    assert {k: v for k, v in known.items() if k in ("role", "status")} == {
        k: v for k, v in unknown.items() if k in ("role", "status")
    }


async def test_reinviting_the_same_address_keeps_one_pending_invite(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    first = (await _invite(a, tid, "b@example.com", "viewer")).json()
    second = await _invite(a, tid, "B@example.com", "editor")
    assert second.status_code == 201
    assert second.json()["id"] == first["id"] and second.json()["role"] == "editor"
    rows = (await db_session.scalars(select(TripInvite))).all()
    assert len(rows) == 1


async def test_invite_rules(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    tid = await _trip(a)
    r = await _invite(a, tid, "ed@example.com", "editor")
    await ed.post(f"/api/invites/{r.json()['id']}/accept")
    assert (await _invite(ed, tid, "x@example.com", "viewer")).status_code == 403
    assert (await _invite(a, tid, "ed@example.com", "viewer")).status_code == 409
    assert (await _invite(a, tid, "x@example.com", "boss")).status_code == 422


async def test_invitee_lists_accepts_and_gets_membership(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "editor")).json()
    assert (await b.get(f"/api/trips/{tid}")).status_code == 404

    listed = (await b.get("/api/invites")).json()
    assert [i["id"] for i in listed] == [inv["id"]]
    assert listed[0]["trip_id"] == tid and listed[0]["trip_title"] == "Portugal"
    assert listed[0]["role"] == "editor" and listed[0]["invited_by_name"]

    r = await b.post(f"/api/invites/{inv['id']}/accept")
    assert r.status_code == 200, r.text
    assert r.json()["id"] == tid and r.json()["role"] == "editor"
    assert (await b.get(f"/api/trips/{tid}")).status_code == 200
    assert (await b.get("/api/invites")).json() == []
    # idempotent
    again = await b.post(f"/api/invites/{inv['id']}/accept")
    assert again.status_code == 200 and again.json()["role"] == "editor"
    assert await _members(db_session, tid) == 2


async def test_invite_for_an_address_without_account_is_matched_after_sign_up(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "late@example.com", "viewer")).json()
    late = await make_actor("late@example.com")
    assert [i["id"] for i in (await late.get("/api/invites")).json()] == [inv["id"]]
    assert (await late.post(f"/api/invites/{inv['id']}/accept")).status_code == 200


async def test_decline_removes_invite_without_membership(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "viewer")).json()
    assert (await b.post(f"/api/invites/{inv['id']}/decline")).status_code == 204
    assert (await b.post(f"/api/invites/{inv['id']}/decline")).status_code == 204
    assert (await b.get("/api/invites")).json() == []
    assert await _members(db_session, tid) == 1
    assert (await b.post(f"/api/invites/{inv['id']}/accept")).status_code == 409
    # the owner can invite again afterwards
    assert (await _invite(a, tid, "b@example.com", "viewer")).status_code == 201


async def test_accepting_an_accepted_invite_cannot_be_declined(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "viewer")).json()
    await b.post(f"/api/invites/{inv['id']}/accept")
    assert (await b.post(f"/api/invites/{inv['id']}/decline")).status_code == 409


async def test_owner_lists_and_revokes_pending_invites(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "viewer")).json()
    pending = (await a.get(f"/api/trips/{tid}/invites")).json()
    assert [(i["id"], i["email"], i["role"], i["status"]) for i in pending] == [
        (inv["id"], "b@example.com", "viewer", "pending")
    ]
    assert (await a.delete(f"/api/trips/{tid}/invites/{inv['id']}")).status_code == 204
    assert (await a.get(f"/api/trips/{tid}/invites")).json() == []
    assert (await b.get("/api/invites")).json() == []
    # a revoked invite cannot be accepted
    assert (await b.post(f"/api/invites/{inv['id']}/accept")).status_code == 409
    assert await _members(db_session, tid) == 1


async def test_cannot_revoke_an_accepted_invite(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "viewer")).json()
    await b.post(f"/api/invites/{inv['id']}/accept")
    assert (await a.delete(f"/api/trips/{tid}/invites/{inv['id']}")).status_code == 409


async def test_only_owners_manage_invites(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    ed = await make_actor("ed@example.com")
    out = await make_actor("out@example.com")
    tid = await _trip(a)
    r = (await _invite(a, tid, "ed@example.com", "editor")).json()
    await ed.post(f"/api/invites/{r['id']}/accept")
    inv = (await _invite(a, tid, "x@example.com", "viewer")).json()
    assert (await ed.get(f"/api/trips/{tid}/invites")).status_code == 403
    assert (await ed.delete(f"/api/trips/{tid}/invites/{inv['id']}")).status_code == 403
    assert (await out.get(f"/api/trips/{tid}/invites")).status_code == 404
    assert (await out.delete(f"/api/trips/{tid}/invites/{inv['id']}")).status_code == 404


async def test_other_users_cannot_see_accept_or_decline_an_invite(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    c = await make_actor("c@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "viewer")).json()
    assert (await c.get("/api/invites")).json() == []
    assert (await c.post(f"/api/invites/{inv['id']}/accept")).status_code == 404
    assert (await c.post(f"/api/invites/{inv['id']}/decline")).status_code == 404
    assert (await c.get(f"/api/trips/{tid}")).status_code == 404
    assert (await b.post(f"/api/invites/{uuid.uuid4()}/accept")).status_code == 404


async def test_invite_for_a_deleted_trip_is_gone(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "viewer")).json()
    assert (await a.delete(f"/api/trips/{tid}")).status_code == 204
    assert (await b.get("/api/invites")).json() == []
    assert (await b.post(f"/api/invites/{inv['id']}/accept")).status_code == 404


async def test_pending_invite_does_not_sync_the_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    inv = (await _invite(a, tid, "b@example.com", "viewer")).json()
    pulled = (await b.client.get("/api/sync")).json()
    assert pulled["trips"] == [] and pulled["memberships"] == []
    await b.post(f"/api/invites/{inv['id']}/accept")
    pulled = (await b.client.get("/api/sync")).json()
    assert [t["id"] for t in pulled["trips"]] == [tid]


async def test_requires_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.client.cookies.clear()
    assert (await a.get("/api/invites")).status_code == 401
