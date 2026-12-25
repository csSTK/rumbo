import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from tests.helpers.polls import shared_place
from tests.helpers.trips import _day, _days, _trip


async def _invite(owner, t: str, email: str, role: str) -> None:  # type: ignore[no-untyped-def]
    r = await owner.invite(t, email, role)
    assert r.status_code in (200, 201), r.text


async def _poll(a, t: str, places: list[str], **extra) -> dict:  # type: ignore[no-untyped-def]
    body = {"question": "Where to sleep?", "place_ids": places, **extra}
    r = await a.post(f"/api/trips/{t}/polls", body)
    assert r.status_code == 201, r.text
    return r.json()


def _opt(poll: dict, place: str) -> str:
    return next(x["id"] for x in poll["options"] if x["place"]["id"] == place)


async def _setup(make_actor, db: AsyncSession):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    e = await make_actor("e@example.com")
    v = await make_actor("v@example.com")
    o = await make_actor("o@example.com")
    t = await _trip(a)
    await _invite(a, t, "e@example.com", "editor")
    await _invite(a, t, "v@example.com", "viewer")
    p1, p2, p3 = await shared_place(db), await shared_place(db), await shared_place(db)
    return a, e, v, o, t, [p1, p2, p3]


async def test_create_list_get_and_shape(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(e, t, ps[:2], day_id=day["id"])
    assert poll["status"] == "open" and poll["day_id"] == day["id"]
    assert {x["place"]["id"] for x in poll["options"]} == set(ps[:2])
    assert [x["votes"] for x in poll["options"]] == [0, 0]
    assert poll["my_vote_option_id"] is None and poll["total_votes"] == 0
    got = await v.get(f"/api/trips/{t}/polls/{poll['id']}")
    assert got.status_code == 200 and got.json()["id"] == poll["id"]
    lst = await v.get(f"/api/trips/{t}/polls")
    assert [x["id"] for x in lst.json()] == [poll["id"]]
    assert (await a.get(f"/api/trips/{t}/polls/{uuid.uuid4()}")).status_code == 404


async def test_create_validation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/polls"
    q = "Where?"
    assert (await a.post(url, {"question": q, "place_ids": ps[:1]})).status_code == 422
    assert (await a.post(url, {"question": q, "place_ids": [ps[0], ps[0]]})).status_code == 422
    assert (await a.post(url, {"question": " ", "place_ids": ps[:2]})).status_code == 422
    bad = [ps[0], str(uuid.uuid4())]
    assert (await a.post(url, {"question": q, "place_ids": bad})).status_code == 422
    other_trip = await _trip(o)
    other_day = await _day(o, other_trip)
    r = await a.post(url, {"question": q, "place_ids": ps[:2], "day_id": other_day["id"]})
    assert r.status_code == 422


async def test_roles(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/polls"
    body = {"question": "Q", "place_ids": ps[:2]}
    assert (await v.post(url, body)).status_code == 403
    poll = await _poll(e, t, ps[:2])
    pu = f"{url}/{poll['id']}"
    opt = _opt(poll, ps[0])
    assert (await v.post(f"{pu}/close", {})).status_code == 403
    assert (await v.delete(pu)).status_code == 403
    # any member, including a viewer, votes
    r = await v.post(f"{pu}/vote", {"option_id": opt})
    assert r.status_code == 200, r.text
    assert (await v.delete(f"{pu}/vote")).status_code == 200
    assert (await e.post(f"{pu}/close", {})).status_code == 200
    assert (await e.delete(pu)).status_code == 204
    assert (await a.get(pu)).status_code == 404


async def test_non_member_gets_404_everywhere(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    poll = await _poll(a, t, ps[:2])
    url = f"/api/trips/{t}/polls"
    pu = f"{url}/{poll['id']}"
    opt = _opt(poll, ps[0])
    assert (await o.get(url)).status_code == 404
    assert (await o.post(url, {"question": "Q", "place_ids": ps[:2]})).status_code == 404
    assert (await o.get(pu)).status_code == 404
    assert (await o.post(f"{pu}/vote", {"option_id": opt})).status_code == 404
    assert (await o.delete(f"{pu}/vote")).status_code == 404
    assert (await o.post(f"{pu}/close", {})).status_code == 404
    assert (await o.delete(pu)).status_code == 404
    # a poll of another trip is not reachable through my own trip
    mine = await _trip(o)
    assert (await o.get(f"/api/trips/{mine}/polls/{poll['id']}")).status_code == 404


async def test_one_vote_per_member_change_replaces(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    poll = await _poll(a, t, ps[:2])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    o1, o2 = _opt(poll, ps[0]), _opt(poll, ps[1])
    assert (await a.post(f"{pu}/vote", {"option_id": o1})).status_code == 200
    assert (await e.post(f"{pu}/vote", {"option_id": o1})).status_code == 200
    r = await a.post(f"{pu}/vote", {"option_id": o2})
    assert r.status_code == 200
    body = r.json()
    assert body["my_vote_option_id"] == o2 and body["total_votes"] == 2
    assert {x["id"]: x["votes"] for x in body["options"]} == {o1: 1, o2: 1}
    mine = (await e.get(pu)).json()
    assert mine["my_vote_option_id"] == o1
    r = await a.delete(f"{pu}/vote")
    assert r.json()["my_vote_option_id"] is None and r.json()["total_votes"] == 1
    assert (await a.delete(f"{pu}/vote")).status_code == 200  # idempotent


async def test_vote_option_must_belong_to_poll(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    p1 = await _poll(a, t, ps[:2])
    p2 = await _poll(a, t, ps[1:])
    foreign = _opt(p2, ps[2])
    r = await a.post(f"/api/trips/{t}/polls/{p1['id']}/vote", {"option_id": foreign})
    assert r.status_code == 422
    r = await a.post(f"/api/trips/{t}/polls/{p1['id']}/vote", {"option_id": str(uuid.uuid4())})
    assert r.status_code == 422


async def test_closed_poll_rejects_votes_and_second_close(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    poll = await _poll(a, t, ps[:2])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    opt = _opt(poll, ps[0])
    assert (await a.post(f"{pu}/vote", {"option_id": opt})).status_code == 200
    closed = await a.post(f"{pu}/close", {})
    assert closed.status_code == 200 and closed.json()["status"] == "closed"
    assert (await e.post(f"{pu}/vote", {"option_id": opt})).status_code == 409
    assert (await a.delete(f"{pu}/vote")).status_code == 409
    assert (await a.post(f"{pu}/close", {})).status_code == 409
    assert (await a.get(pu)).json()["total_votes"] == 1


async def test_close_adds_winner_as_stop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2], day_id=day["id"])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    o1, o2 = _opt(poll, ps[0]), _opt(poll, ps[1])
    await a.post(f"{pu}/vote", {"option_id": o2})
    await e.post(f"{pu}/vote", {"option_id": o2})
    await v.post(f"{pu}/vote", {"option_id": o1})
    r = await a.post(f"{pu}/close", {"add_winner_to_day": True})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "closed"
    stops = (await _days(a, t))[0]["stops"]
    assert [s["place"]["id"] for s in stops] == [ps[1]]


async def test_close_winner_uses_body_day_when_poll_has_none(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    await a.post(f"{pu}/vote", {"option_id": _opt(poll, ps[0])})
    r = await a.post(f"{pu}/close", {"add_winner_to_day": True, "day_id": day["id"]})
    assert r.status_code == 200, r.text
    assert [s["place"]["id"] for s in (await _days(a, t))[0]["stops"]] == [ps[0]]


async def test_close_winner_without_day_is_422_and_stays_open(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    poll = await _poll(a, t, ps[:2])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    await a.post(f"{pu}/vote", {"option_id": _opt(poll, ps[0])})
    assert (await a.post(f"{pu}/close", {"add_winner_to_day": True})).status_code == 422
    other_day = await _day(o, await _trip(o))
    r = await a.post(f"{pu}/close", {"add_winner_to_day": True, "day_id": other_day["id"]})
    assert r.status_code == 422
    assert (await a.get(pu)).json()["status"] == "open"


async def test_close_tie_needs_option_id(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2], day_id=day["id"])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    o1, o2 = _opt(poll, ps[0]), _opt(poll, ps[1])
    # zero votes is a tie too
    assert (await a.post(f"{pu}/close", {"add_winner_to_day": True})).status_code == 409
    await a.post(f"{pu}/vote", {"option_id": o1})
    await e.post(f"{pu}/vote", {"option_id": o2})
    assert (await a.post(f"{pu}/close", {"add_winner_to_day": True})).status_code == 409
    assert (await a.get(pu)).json()["status"] == "open"
    assert (await _days(a, t))[0]["stops"] == []
    r = await a.post(f"{pu}/close", {"add_winner_to_day": True, "option_id": o2})
    assert r.status_code == 200, r.text
    assert [s["place"]["id"] for s in (await _days(a, t))[0]["stops"]] == [ps[1]]


async def test_close_option_id_must_belong_to_poll(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2], day_id=day["id"])
    r = await a.post(
        f"/api/trips/{t}/polls/{poll['id']}/close",
        {"add_winner_to_day": True, "option_id": str(uuid.uuid4())},
    )
    assert r.status_code == 422


async def test_deleting_the_day_keeps_the_poll_unlinked(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    day = await _day(a, t)
    poll = await _poll(a, t, ps[:2], day_id=day["id"])
    assert (await a.delete(f"/api/trips/{t}/days/{day['id']}")).status_code == 204
    got = (await a.get(f"/api/trips/{t}/polls/{poll['id']}")).json()
    assert got["day_id"] is None
    # soft-deleted day: closing with the winner needs another day
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    await a.post(f"{pu}/vote", {"option_id": _opt(poll, ps[0])})
    assert (await a.post(f"{pu}/close", {"add_winner_to_day": True})).status_code == 422


async def test_options_keep_the_order_the_user_entered(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, v, o, t, ps = await _setup(make_actor, db_session)
    # Options of one poll share created_at, so only the stored position can keep the entered
    # order. Enter them in reverse id order: a (created_at, id) sort would give the opposite.
    entered = sorted(ps, reverse=True)
    poll = await _poll(a, t, entered)
    assert [x["place"]["id"] for x in poll["options"]] == entered
    got = await v.get(f"/api/trips/{t}/polls/{poll['id']}")
    assert [x["place"]["id"] for x in got.json()["options"]] == entered


async def _three_voters(make_actor, db):  # type: ignore[no-untyped-def]
    """a and e vote for the first place, f for the second (2:1)."""
    a, e, v, o, t, ps = await _setup(make_actor, db)
    f = await make_actor("f@example.com")
    await _invite(a, t, "f@example.com", "editor")
    poll = await _poll(a, t, ps[:2])
    pid, first, second = poll["id"], _opt(poll, ps[0]), _opt(poll, ps[1])
    for who, opt in ((a, first), (e, first), (f, second)):
        assert (
            await who.post(f"/api/trips/{t}/polls/{pid}/vote", {"option_id": opt})
        ).status_code == 200
    return a, e, f, t, pid


async def _member_id(a, t: str, email: str) -> str:  # type: ignore[no-untyped-def]
    members = (await a.get(f"/api/trips/{t}/members")).json()
    return next(m["user_id"] for m in members if m["email"] == email)


async def test_removing_a_voter_drops_their_vote_from_an_open_poll(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, f, t, pid = await _three_voters(make_actor, db_session)
    day = await _day(a, t)
    r = await a.delete(f"/api/trips/{t}/members/{await _member_id(a, t, 'e@example.com')}")
    assert r.status_code == 204, r.text
    poll = (await a.get(f"/api/trips/{t}/polls/{pid}")).json()
    assert sorted(x["votes"] for x in poll["options"]) == [1, 1]
    assert poll["total_votes"] == 2
    assert (
        await a.post(
            f"/api/trips/{t}/polls/{pid}/close", {"add_winner_to_day": True, "day_id": day["id"]}
        )
    ).status_code == 409


async def test_leaving_drops_the_vote_from_an_open_poll(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, f, t, pid = await _three_voters(make_actor, db_session)
    day = await _day(a, t)
    r = await e.delete(f"/api/trips/{t}/members/{await _member_id(a, t, 'e@example.com')}")
    assert r.status_code == 204, r.text
    poll = (await a.get(f"/api/trips/{t}/polls/{pid}")).json()
    assert poll["total_votes"] == 2
    assert (
        await a.post(
            f"/api/trips/{t}/polls/{pid}/close", {"add_winner_to_day": True, "day_id": day["id"]}
        )
    ).status_code == 409


async def test_removing_a_voter_keeps_votes_of_closed_polls(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, e, f, t, pid = await _three_voters(make_actor, db_session)
    assert (await a.post(f"/api/trips/{t}/polls/{pid}/close", {})).status_code == 200
    r = await a.delete(f"/api/trips/{t}/members/{await _member_id(a, t, 'e@example.com')}")
    assert r.status_code == 204, r.text
    poll = (await a.get(f"/api/trips/{t}/polls/{pid}")).json()
    assert poll["status"] == "closed" and poll["total_votes"] == 3
    assert sorted(x["votes"] for x in poll["options"]) == [1, 2]
