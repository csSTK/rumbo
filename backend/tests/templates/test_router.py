import json
import uuid
from datetime import UTC, datetime

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.checklist.models import ChecklistItem
from rumbo.integrations.routing import get_router
from rumbo.templates.models import TripTemplate
from rumbo.trips.models import Day, Lodging, Stay, Stop, Trip, TripMember
from rumbo.wishlist.models import WishlistItem
from tests.helpers.routing import FakeRouter
from tests.trips.test_duplicate import _assert_nothing_excluded
from tests.trips.test_sharing import _anon
from tests.trips.test_snapshot import SECRETS, _uid, _world

OWNER, MEMBER = "owner@example.com", "member@example.com"


async def _as(make_actor, email):  # type: ignore[no-untyped-def]
    actor = await make_actor(email)
    actor.app.dependency_overrides[get_router] = lambda: FakeRouter()
    return actor


async def _save(actor, trip_id, **body):  # type: ignore[no-untyped-def]
    return await actor.post(f"/api/trips/{trip_id}/templates", {"title": "Tpl", **body})


async def _rows(db, model, trip_id):  # type: ignore[no-untyped-def]
    return list(await db.scalars(select(model).where(model.trip_id == trip_id)))


@pytest.mark.parametrize("role", ["owner", "editor", "viewer"])
async def test_every_member_role_can_save_a_template(  # type: ignore[no-untyped-def]
    make_actor, db_session, role
) -> None:
    trip, _ = await _world(make_actor, db_session)
    if role == "viewer":
        m = await db_session.scalar(select(TripMember).where(TripMember.role == "editor"))
        m.role = "viewer"
        await db_session.flush()
    actor = await _as(make_actor, OWNER if role == "owner" else MEMBER)
    r = await _save(actor, trip.id, description="d")
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["title"] == "Tpl" and body["description"] == "d"
    assert body["travel_style"] == "road_trip" and body["day_count"] == 2
    assert body["stay_names"] == ["Lisbon", "Porto"]
    assert body["preview_points"] and "payload" not in body
    row = await db_session.get(TripTemplate, uuid.UUID(body["id"]))
    assert row is not None and row.source_trip_id == trip.id
    assert row.owner_user_id == await _uid(actor)


async def test_save_does_not_touch_the_source_rows(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    await db_session.refresh(trip)
    before = (trip.version, trip.updated_at)
    owner = await _as(make_actor, OWNER)
    assert (await _save(owner, trip.id)).status_code == 201
    await db_session.refresh(trip)
    assert (trip.version, trip.updated_at) == before


async def test_save_from_trip_non_member_unknown_and_auth(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    outsider = await _as(make_actor, "outsider@example.com")
    assert (await _save(outsider, trip.id)).status_code == 404
    assert (await _save(outsider, uuid.uuid4())).status_code == 404
    owner = await _as(make_actor, OWNER)
    url = f"/api/trips/{trip.id}/templates"
    assert (await _anon(owner).post(url, json={"title": "x"})).status_code == 401
    assert (await owner.client.post(url, json={"title": "x"})).status_code == 403


async def test_save_from_share_token_uses_public_profile(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    token = (await owner.post(f"/api/trips/{trip.id}/share-link")).json()["token"]
    other = await _as(make_actor, "other@example.com")
    r = await other.post(f"/api/shared/{token}/templates", {"title": "Shared"})
    assert r.status_code == 201, r.text
    row = await db_session.get(TripTemplate, uuid.UUID(r.json()["id"]))
    assert row is not None and row.source_trip_id is None
    assert str(trip.id) not in json.dumps(r.json())
    text = json.dumps(row.payload)
    for secret in SECRETS + ["doorcode-4711-marker", "day note one", "stop note a", "Tent"]:
        assert secret not in text
    snap = row.payload
    assert snap["wishlist"] == [] and snap["origin"] is None and snap["packing"] == []
    assert snap["trip"]["fuel_price"] is None and snap["trip"]["fuel_consumption_per_100"] is None
    assert snap["trip"]["vehicle_height_m"] == "3.10"  # camper dims travel along
    created = await other.post(f"/api/templates/{r.json()['id']}/trips", {})
    assert created.status_code == 201
    new = uuid.UUID(created.json()["id"])
    await _assert_nothing_excluded(db_session, new)
    assert await _rows(db_session, WishlistItem, new) == []
    assert await _rows(db_session, ChecklistItem, new) == []
    assert [lod.notes for lod in await _rows(db_session, Lodging, new)] == [None]
    for d in await _rows(db_session, Day, new):
        assert d.notes is None


async def test_share_template_with_opt_in_keeps_origin_and_wishlist(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    link = await owner.post(
        f"/api/trips/{trip.id}/share-link", {"include_origin": True, "include_wishlist": True}
    )
    r = await owner.post(f"/api/shared/{link.json()['token']}/templates", {"title": "S"})
    assert r.status_code == 201
    row = await db_session.get(TripTemplate, uuid.UUID(r.json()["id"]))
    assert row is not None
    assert row.payload["origin"] is not None and len(row.payload["wishlist"]) == 2
    assert row.payload["trip"]["fuel_price"] is None


async def test_share_token_revoked_unknown_anonymous(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    token = (await owner.post(f"/api/trips/{trip.id}/share-link")).json()["token"]
    assert (
        await _anon(owner).post(f"/api/shared/{token}/templates", json={"title": "x"})
    ).status_code == 401
    assert (
        await owner.client.post(f"/api/shared/{token}/templates", json={"title": "x"})
    ).status_code == 403
    assert (await owner.post("/api/shared/nope/templates", {"title": "x"})).status_code == 404
    assert (await owner.delete(f"/api/trips/{trip.id}/share-link")).status_code == 204
    assert (await owner.post(f"/api/shared/{token}/templates", {"title": "x"})).status_code == 404


async def test_share_save_is_limited_per_ip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.common.ratelimit import RateLimiter

    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    token = (await owner.post(f"/api/trips/{trip.id}/share-link")).json()["token"]
    owner.app.state.share_limiter = RateLimiter(1, 60)
    assert (await owner.post(f"/api/shared/{token}/templates", {"title": "a"})).status_code == 201
    assert (await owner.post(f"/api/shared/{token}/templates", {"title": "b"})).status_code == 429


async def test_template_rate_limit_applies_to_save_and_use(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.common.ratelimit import RateLimiter

    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    owner.app.state.template_limiter = RateLimiter(2, 60)
    first = await _save(owner, trip.id)
    assert first.status_code == 201
    assert (await owner.post(f"/api/templates/{first.json()['id']}/trips", {})).status_code == 201
    assert (await _save(owner, trip.id)).status_code == 429


async def _two_users_template(make_actor, db_session):  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    tid = (await _save(owner, trip.id)).json()["id"]
    outsider = await _as(make_actor, "outsider@example.com")
    return trip, owner, outsider, tid


async def test_foreign_template_is_404_everywhere(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, owner, outsider, tid = await _two_users_template(make_actor, db_session)
    url = f"/api/templates/{tid}"
    assert (await outsider.get(url)).status_code == 404
    assert (await outsider.patch(url, {"title": "x"})).status_code == 404
    assert (await outsider.delete(url)).status_code == 404
    assert (await outsider.post(f"{url}/trips", {})).status_code == 404
    assert (await outsider.get("/api/templates")).json() == []
    unknown = f"/api/templates/{uuid.uuid4()}"
    assert (await owner.get(unknown)).status_code == 404
    assert (await owner.get(url)).status_code == 200


async def test_templates_need_session_and_csrf_on_writes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, owner, _, tid = await _two_users_template(make_actor, db_session)
    anon = _anon(owner)
    assert (await anon.get("/api/templates")).status_code == 401
    assert (await anon.get(f"/api/templates/{tid}")).status_code == 401
    assert (await anon.patch(f"/api/templates/{tid}", json={"title": "x"})).status_code == 401
    assert (await anon.delete(f"/api/templates/{tid}")).status_code == 401
    assert (await anon.post(f"/api/templates/{tid}/trips", json={})).status_code == 401
    c: AsyncClient = owner.client
    assert (await c.patch(f"/api/templates/{tid}", json={"title": "x"})).status_code == 403
    assert (await c.delete(f"/api/templates/{tid}")).status_code == 403
    assert (await c.post(f"/api/templates/{tid}/trips", json={})).status_code == 403


async def test_list_newest_first_rename_describe_delete(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    a = (await _save(owner, trip.id, title="A", description="old")).json()["id"]
    b = (await _save(owner, trip.id, title="B")).json()["id"]
    # the test session is one transaction, so now() is identical: order the rows explicitly
    for i, tid in enumerate((a, b)):
        row = await db_session.get(TripTemplate, uuid.UUID(tid))
        assert row is not None
        row.created_at = datetime(2030, 1, 1 + i, tzinfo=UTC)
    await db_session.flush()
    listed = (await owner.get("/api/templates")).json()
    assert [t["id"] for t in listed] == [b, a]
    r = await owner.patch(f"/api/templates/{a}", {"title": "A2", "description": None})
    assert r.status_code == 200 and r.json()["title"] == "A2" and r.json()["description"] is None
    r = await owner.patch(f"/api/templates/{a}", {"description": "new"})
    assert r.json()["title"] == "A2" and r.json()["description"] == "new"
    assert (await owner.patch(f"/api/templates/{a}", {"title": None})).status_code == 422
    assert (await owner.patch(f"/api/templates/{a}", {"title": ""})).status_code == 422
    assert (await owner.delete(f"/api/templates/{a}")).status_code == 204
    assert (await owner.get(f"/api/templates/{a}")).status_code == 404
    assert [t["id"] for t in (await owner.get("/api/templates")).json()] == [b]


async def test_title_and_description_lengths(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    for body in ({"title": ""}, {"title": "x" * 201}, {"title": "ok", "description": "d" * 2001}):
        r = await owner.post(f"/api/trips/{trip.id}/templates", body)
        assert r.status_code == 422 and r.json()["code"] == "validation_error"
    ok = await owner.post(
        f"/api/trips/{trip.id}/templates", {"title": "x" * 200, "description": "d" * 2000}
    )
    assert ok.status_code == 201


async def test_101st_template_is_409(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    uid = await _uid(owner)
    db_session.add_all(
        TripTemplate(
            owner_user_id=uid,
            title=f"t{i}",
            travel_style="road_trip",
            day_count=0,
            schema_version=1,
            payload={},
        )
        for i in range(100)
    )
    await db_session.flush()
    r = await _save(owner, trip.id)
    assert r.status_code == 409 and r.json()["code"] == "template_limit_reached"
    share = (await owner.post(f"/api/trips/{trip.id}/share-link")).json()["token"]
    r = await owner.post(f"/api/shared/{share}/templates", {"title": "x"})
    assert r.status_code == 409


async def test_oversized_payload_is_413(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    from rumbo.templates import service

    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    monkeypatch.setattr(service, "MAX_PAYLOAD_BYTES", 100)
    r = await _save(owner, trip.id)
    assert r.status_code == 413 and r.json()["code"] == "template_too_large"


async def test_corrupt_payload_or_unknown_version_is_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, owner, _, tid = await _two_users_template(make_actor, db_session)
    row = await db_session.get(TripTemplate, uuid.UUID(tid))
    assert row is not None
    row.payload = {"schema_version": 1, "trip": {"nope": 1}}
    await db_session.flush()
    for call in (
        owner.get(f"/api/templates/{tid}"),
        owner.post(f"/api/templates/{tid}/trips", {}),
    ):
        r = await call
        assert r.status_code == 422 and r.json()["code"] == "template_unsupported"
    row.payload = {"schema_version": 2}
    await db_session.flush()
    r = await owner.get(f"/api/templates/{tid}")
    assert r.status_code == 422 and r.json()["code"] == "template_unsupported"
    # still deletable
    assert (await owner.delete(f"/api/templates/{tid}")).status_code == 204


async def test_use_after_source_edit_and_delete_matches_duplicate(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    dup = (await owner.post(f"/api/trips/{trip.id}/duplicate", {"start_date": "2028-01-10"})).json()
    tid = (await _save(owner, trip.id)).json()["id"]
    await owner.patch(f"/api/trips/{trip.id}", {"title": "Changed"})
    await db_session.execute(
        Stop.__table__.update()
        .where(Stop.day_id.in_(select(Day.id).where(Day.trip_id == trip.id)))
        .values(deleted_at=datetime.now(UTC))
    )
    assert (await owner.delete(f"/api/trips/{trip.id}")).status_code == 204
    await db_session.refresh(await db_session.get(TripTemplate, uuid.UUID(tid)))
    row = await db_session.get(TripTemplate, uuid.UUID(tid))
    assert row is not None
    r = await owner.post(f"/api/templates/{tid}/trips", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    new = r.json()
    assert new["title"] == "Tpl" and new["role"] == "owner"
    assert new["start_date"] == dup["start_date"]  # the span is the day count, not the date range

    async def itinerary(trip_id):  # type: ignore[no-untyped-def]
        t = uuid.UUID(trip_id)
        days = sorted(await _rows(db_session, Day, t), key=lambda d: d.position)
        out = []
        for d in days:
            stops = await db_session.scalars(
                select(Stop).where(Stop.day_id == d.id).order_by(Stop.position)
            )
            out.append((d.title, d.notes, [(s.kind, s.notes) for s in stops]))
        stays = sorted(await _rows(db_session, Stay, t), key=lambda s: s.position)
        items = sorted(await _rows(db_session, ChecklistItem, t), key=lambda i: i.position)
        return out, [s.nights for s in stays], [(i.title, i.position) for i in items]

    assert await itinerary(new["id"]) == await itinerary(dup["id"])
    assert [i[1] for i in (await itinerary(new["id"]))[2]] == [0, 1]
    assert (await itinerary(new["id"]))[2] != []
    me = await db_session.get(User, await _uid(owner))
    members = await _rows(db_session, TripMember, uuid.UUID(new["id"]))
    assert [(m.user_id, m.role) for m in members] == [(me.id, "owner")]
    await _assert_nothing_excluded(db_session, uuid.UUID(new["id"]))


async def test_use_start_date_and_title_defaults(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    tid = (await _save(owner, trip.id, title="My tpl")).json()["id"]
    undated = (await owner.post(f"/api/templates/{tid}/trips", {})).json()
    assert undated["title"] == "My tpl" and undated["start_date"] is None
    dated = (
        await owner.post(
            f"/api/templates/{tid}/trips", {"title": "Named", "start_date": "2029-03-01"}
        )
    ).json()
    assert dated["title"] == "Named"
    assert (dated["start_date"], dated["end_date"]) == ("2029-03-01", "2029-03-02")
    assert (await owner.post(f"/api/templates/{tid}/trips", {"title": ""})).status_code == 422
    assert (await owner.post(f"/api/templates/{tid}/trips", {"x": 1})).status_code == 422


async def test_deleting_source_trip_keeps_template_and_user_delete_cascades(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    trip, _ = await _world(make_actor, db_session)
    owner = await _as(make_actor, OWNER)
    tid = uuid.UUID((await _save(owner, trip.id)).json()["id"])
    await db_session.delete(await db_session.get(Trip, trip.id))
    await db_session.flush()
    await db_session.refresh(await db_session.get(TripTemplate, tid))
    row = await db_session.get(TripTemplate, tid)
    assert row is not None and row.source_trip_id is None
    assert (await owner.get(f"/api/templates/{tid}")).status_code == 200
    user = await db_session.get(User, await _uid(owner))
    await db_session.delete(user)
    await db_session.flush()
    db_session.expire_all()
    assert await db_session.get(TripTemplate, tid) is None
