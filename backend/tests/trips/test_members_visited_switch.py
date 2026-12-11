import uuid

from tests.helpers.sync import pull
from tests.helpers.trips import _trip


async def test_patch_me_rejects_other_fields_and_missing_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    r = await a.patch(f"/api/trips/{t}/members/me", {"count_in_visited": False, "role": "viewer"})
    assert r.status_code == 422
    r = await a.patch(f"/api/trips/{t}/members/me", {"role": "viewer"})
    assert r.status_code == 422
    assert (await a.get(f"/api/trips/{t}/members/me")).json() == {
        "role": "owner",
        "count_in_visited": True,
    }
    a.client.cookies.clear()
    assert (await a.get(f"/api/trips/{t}/members/me")).status_code == 401


async def test_patch_me_without_csrf_header_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    r = await a.client.patch(f"/api/trips/{t}/members/me", json={"count_in_visited": False})
    assert r.status_code == 403


async def test_non_member_gets_404_on_get_and_patch(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t = await _trip(a)
    assert (await b.get(f"/api/trips/{t}/members/me")).status_code == 404
    r = await b.patch(f"/api/trips/{t}/members/me", {"count_in_visited": False})
    assert r.status_code == 404
    r = await b.patch(f"/api/trips/{uuid.uuid4()}/members/me", {"count_in_visited": False})
    assert r.status_code == 404
    # The owner's own flag is untouched.
    assert (await a.get(f"/api/trips/{t}/members/me")).json()["count_in_visited"] is True


async def test_patch_me_leaves_role_and_other_members_alone(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    await a.invite(t, "b@example.com", "viewer")
    b = await make_actor("b@example.com")
    await b.patch(f"/api/trips/{t}/members/me", {"count_in_visited": False})
    assert (await a.get(f"/api/trips/{t}/members/me")).json()["count_in_visited"] is True
    roles = {m["email"]: m["role"] for m in (await a.get(f"/api/trips/{t}/members")).json()}
    assert roles == {"a@example.com": "owner", "b@example.com": "viewer"}


async def test_member_list_and_sync_memberships_never_carry_the_flag(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    await a.patch(f"/api/trips/{t}/members/me", {"count_in_visited": False})
    members = (await a.get(f"/api/trips/{t}/members")).json()
    assert all("count_in_visited" not in m for m in members)
    body = await pull(a)
    assert body["memberships"] == [{"trip_id": t, "role": "owner"}]


async def test_member_list_and_sync_memberships_never_carry_home_country(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    await a.invite(t, "b@example.com", "editor")
    b = await make_actor("b@example.com")
    assert (await b.patch("/api/me", {"home_country": "PT"})).status_code == 200
    members = (await a.get(f"/api/trips/{t}/members")).json()
    assert len(members) == 2
    assert all("home_country" not in m for m in members)
    assert "PT" not in str(members)
    body = await pull(a)
    assert "home_country" not in str(body)
