from tests.helpers.sync import _id, pull, push, trip_change


async def test_member_who_joined_through_a_link_pulls_the_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    joiner = await make_actor("joiner@example.com")
    t = _id()
    assert (await push(owner, trip_change(t))).status_code == 200
    r = await owner.post(f"/api/trips/{t}/invite-links", {"role": "viewer"})
    assert r.status_code == 201, r.text
    assert [x["id"] for x in (await pull(joiner))["trips"]] == []

    assert (await joiner.post(f"/api/join/{r.json()['token']}")).status_code == 201
    pulled = await pull(joiner)
    assert [x["id"] for x in pulled["trips"]] == [t]
    assert {(m["trip_id"], m["role"]) for m in pulled["memberships"]} == {(t, "viewer")}
    assert "joined_via_link_id" not in str(pulled)
