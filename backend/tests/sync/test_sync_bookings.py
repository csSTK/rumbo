import uuid

from tests.helpers.sync import (
    _id,
    change,
    ids,
    invite,
    place_change,
    pull,
    push,
    seed,
    trip_change,
    txn_since,
)


def booking_change(id: str, trip: str, base: int | None = None, **data):  # type: ignore[no-untyped-def]
    body = {"trip_id": trip, "type": "train", **data}
    if base is not None:
        body.pop("trip_id")
    return change("bookings", id, body, base)


async def test_booking_push_then_pull(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    b = _id()
    r = await push(a, booking_change(b, s["trip"], provider="Renfe", stop_id=s["s1"]))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["provider"] == "Renfe" and res["row"]["has_attachment"] is False
    body = await pull(a)
    assert ids(body["bookings"]) == {b}
    assert "attachment_key" not in body["bookings"][0]


async def test_booking_in_same_batch_as_trip_and_stop(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, p, d, s, b = (_id() for _ in range(5))
    r = await push(
        a,
        booking_change(b, t, stop_id=s),
        change("stops", s, {"day_id": d, "place_id": p, "kind": "sight"}),
        change("days", d, {"trip_id": t}),
        place_change(p),
        trip_change(t),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 5, r.text


async def test_booking_update_conflict_and_delete(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    b = _id()
    await push(a, booking_change(b, s["trip"]))
    r = await push(a, booking_change(b, s["trip"], base=1, provider="X"))
    res = r.json()["results"][0]
    assert res["status"] == "applied" and res["row"]["version"] == 2
    stale = (await push(a, booking_change(b, s["trip"], base=1, provider="Y"))).json()["results"][0]
    assert stale["status"] == "conflict" and stale["row"]["provider"] == "X"
    d = (await push(a, change("bookings", b, {}, 2, deleted=True))).json()["results"][0]
    assert d["status"] == "applied" and d["row"]["deleted_at"] is not None


async def test_attachment_key_is_not_settable_from_sync(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    b = _id()
    key = "a" * 32
    r = await push(a, booking_change(b, s["trip"], attachment_key=key, has_attachment=True))
    assert r.json()["results"][0]["status"] == "applied"
    assert r.json()["results"][0]["row"]["has_attachment"] is False
    r = await push(a, change("bookings", b, {"attachment_key": key}, 1))
    assert r.json()["results"][0]["row"]["has_attachment"] is False
    assert r.json()["results"][0]["row"]["version"] == 1
    r = await push(a, change("bookings", b, {"attachment_version": 9}, 1))
    assert r.json()["results"][0]["row"]["attachment_version"] == 0


async def test_viewer_reads_but_cannot_write(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("o@example.com")
    viewer = await make_actor("v@example.com")
    s = await seed(owner)
    await invite(owner, s["trip"], "v@example.com", "viewer")
    b = _id()
    await push(owner, booking_change(b, s["trip"]))
    assert ids((await pull(viewer))["bookings"]) == {b}
    r = await push(viewer, booking_change(_id(), s["trip"]))
    assert r.json()["results"][0]["code"] == "forbidden"
    r = await push(viewer, booking_change(b, s["trip"], base=1, provider="x"))
    assert r.json()["results"][0]["code"] == "forbidden"
    r = await push(viewer, change("bookings", b, {}, 1, deleted=True))
    assert r.json()["results"][0]["code"] == "forbidden"


async def test_other_users_do_not_see_or_touch_bookings(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("o@example.com")
    other = await make_actor("x@example.com")
    s = await seed(owner)
    b = _id()
    await push(owner, booking_change(b, s["trip"]))
    assert (await pull(other))["bookings"] == []
    r = await push(other, booking_change(_id(), s["trip"]))
    assert r.json()["results"][0]["status"] == "rejected"
    assert r.json()["results"][0]["code"] == "not_found"
    r = await push(other, booking_change(b, s["trip"], base=1, provider="x"))
    assert r.json()["results"][0]["code"] == "not_found"
    r = await push(other, change("bookings", b, {}, 1, deleted=True))
    assert r.json()["results"][0]["code"] == "not_found"


async def test_invalid_booking_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    r = await push(a, booking_change(_id(), s["trip"], type="flight", details={}))
    assert r.json()["results"][0]["status"] == "rejected"
    r = await push(a, booking_change(_id(), s["trip"], stop_id=str(uuid.uuid4())))
    assert r.json()["results"][0]["status"] == "rejected"


async def test_update_echoing_the_same_trip_id_applies(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    b = _id()
    await push(a, booking_change(b, s["trip"]))
    # A client that sends the whole row back includes the unchanged trip_id (any UUID casing).
    r = await push(a, change("bookings", b, {"trip_id": s["trip"].upper(), "provider": "X"}, 1))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["trip_id"] == s["trip"] and res["row"]["provider"] == "X"


async def test_update_to_another_trip_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    other = _id()
    await push(a, trip_change(other))
    b = _id()
    await push(a, booking_change(b, s["trip"]))
    r = await push(a, change("bookings", b, {"trip_id": other, "provider": "x"}, 1))
    res = r.json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    row = next(x for x in (await pull(a))["bookings"] if x["id"] == b)
    assert row["trip_id"] == s["trip"] and row["provider"] is None and row["version"] == 1


async def test_booking_pushed_with_stop_using_private_place_in_one_batch(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, p, d, s, b = (_id() for _ in range(5))
    r = await push(
        a,
        booking_change(b, t, start_place_id=p),
        change("stops", s, {"day_id": d, "place_id": p, "kind": "sight"}),
        change("days", d, {"trip_id": t}),
        place_change(p),
        trip_change(t),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 5, r.text
    assert {x["id"]: x["start_place_id"] for x in (await pull(a))["bookings"]} == {b: p}


async def test_booking_update_resending_unchanged_place_after_stop_deleted(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, p, d, s, b = (_id() for _ in range(5))
    r = await push(
        a,
        booking_change(b, t, start_place_id=p),
        change("stops", s, {"day_id": d, "place_id": p, "kind": "sight"}),
        change("days", d, {"trip_id": t}),
        place_change(p),
        trip_change(t),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 5, r.text
    assert (await a.delete(f"/api/trips/{t}/stops/{s}")).status_code == 204
    version = next(x for x in (await pull(a))["bookings"] if x["id"] == b)["version"]
    r = await push(a, booking_change(b, t, version, start_place_id=p, provider="Renfe"))
    assert r.json()["results"][0]["status"] == "applied", r.text


async def test_bare_type_change_over_sync_resets_details(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    b = _id()
    created = await push(
        a, booking_change(b, s["trip"], type="flight", details={"flight_number": "TP1"})
    )
    assert created.json()["results"][0]["status"] == "applied", created.text
    # A type-only change (no details in the patch) must not validate the flight number as train.
    r = await push(a, change("bookings", b, {"type": "train"}, 1))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["type"] == "train" and res["row"]["details"] == {}


async def test_sync_type_change_with_invalid_details_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    b = _id()
    await push(a, booking_change(b, s["trip"], details={"seat": "61"}))
    # A flight needs a flight number: a type change to flight without details is rejected.
    r = await push(a, change("bookings", b, {"type": "flight"}, 1))
    res = r.json()["results"][0]
    assert res["status"] == "rejected", res
    assert res["row"] is None or res["row"]["type"] == "train"


async def _flight_with_places(a, db_session):  # type: ignore[no-untyped-def]
    from rumbo.trips.models import Place

    places = []
    for name, lon in (("Hamburg Airport", 9.99), ("Lisbon Airport", -9.13)):
        pl = Place(
            name=name,
            location=(lon, 50.0),
            country_code="PT",
            timezone="Europe/Lisbon",
            external_ref=f"osm:{uuid.uuid4()}",
        )
        db_session.add(pl)
        places.append(pl)
    await db_session.flush()
    p1, p2 = str(places[0].id), str(places[1].id)
    await db_session.commit()
    s = await seed(a)
    return s, p1, p2


async def test_booking_places_reach_members_on_full_and_incremental_pull(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    b_user = await make_actor("b@example.com")
    outsider = await make_actor("c@example.com")
    s, p1, p2 = await _flight_with_places(a, db_session)
    await invite(a, s["trip"], "b@example.com", "editor")
    full = await pull(b_user)
    assert {p1, p2}.isdisjoint(ids(full["places"]))
    cursor = await txn_since(db_session)
    bk = _id()
    r = await push(
        a,
        booking_change(
            bk,
            s["trip"],
            type="flight",
            details={"flight_number": "TP1"},
            start_place_id=p1,
            end_place_id=p2,
        ),
    )
    assert r.json()["results"][0]["status"] == "applied", r.text
    inc = await pull(b_user, cursor)
    assert {p1, p2} <= ids(inc["places"])
    assert {p1, p2} <= ids((await pull(b_user))["places"])
    assert {p1, p2}.isdisjoint(ids((await pull(outsider))["places"]))


async def test_booking_timezone_syncs_and_defaults_from_place(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    explicit, defaulted = _id(), _id()
    await push(a, booking_change(explicit, s["trip"], timezone="Asia/Tokyo"))
    await push(a, booking_change(defaulted, s["trip"], stop_id=s["s1"]))
    rows = {r["id"]: r for r in (await pull(a))["bookings"]}
    assert rows[explicit]["timezone"] == "Asia/Tokyo"
    assert rows[defaulted]["timezone"] is not None
    bad = (await push(a, booking_change(_id(), s["trip"], timezone="Nope/Zone"))).json()["results"][
        0
    ]
    assert bad["status"] != "applied"
