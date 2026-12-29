NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def test_create_rejects_zero_max_drive_minutes(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.post("/api/trips", {**NEW, "max_drive_minutes_per_day": 0})
    assert r.status_code == 422, r.text


async def test_create_rejects_negative_max_drive_minutes(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.post("/api/trips", {**NEW, "max_drive_minutes_per_day": -5})
    assert r.status_code == 422, r.text


async def test_create_accepts_positive_or_null_max_drive_minutes(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await a.post("/api/trips", {**NEW, "max_drive_minutes_per_day": 240})
    assert r.status_code == 201, r.text
    assert r.json()["max_drive_minutes_per_day"] == 240
    r = await a.post("/api/trips", {**NEW, "max_drive_minutes_per_day": None})
    assert r.status_code == 201, r.text
    assert r.json()["max_drive_minutes_per_day"] is None


async def test_patch_rejects_zero_max_drive_minutes(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = (await a.post("/api/trips", {**NEW, "max_drive_minutes_per_day": 240})).json()
    r = await a.patch(f"/api/trips/{trip['id']}", {"max_drive_minutes_per_day": 0})
    assert r.status_code == 422, r.text
    got = (await a.get(f"/api/trips/{trip['id']}")).json()
    assert got["max_drive_minutes_per_day"] == 240


async def test_patch_rejects_max_drive_minutes_above_a_day(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = (await a.post("/api/trips", {**NEW, "max_drive_minutes_per_day": 240})).json()
    for bad in (1441, 3_000_000_000):
        r = await a.patch(f"/api/trips/{trip['id']}", {"max_drive_minutes_per_day": bad})
        assert r.status_code == 422, r.text
    r = await a.patch(f"/api/trips/{trip['id']}", {"max_drive_minutes_per_day": 1440})
    assert r.status_code == 200, r.text
    r = await a.post("/api/trips", {**NEW, "max_drive_minutes_per_day": 3_000_000_000})
    assert r.status_code == 422, r.text
