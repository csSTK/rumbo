import pytest

from tests.helpers.trips import NEW, _trip

FIELDS = ("vehicle_height_m", "vehicle_width_m", "vehicle_length_m", "vehicle_weight_t")


async def test_patch_saves_in_range_and_boundary_values(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, vehicle_profile="camper")
    body = {
        "vehicle_height_m": 3.15,
        "vehicle_width_m": 2.3,
        "vehicle_length_m": 7.4,
        "vehicle_weight_t": 3.5,
    }
    r = await a.patch(f"/api/trips/{t}", body)
    assert r.status_code == 200, r.text
    assert {k: r.json()[k] for k in body} == body
    assert {k: (await a.get(f"/api/trips/{t}")).json()[k] for k in body} == body
    low = {
        "vehicle_height_m": 1.5,
        "vehicle_width_m": 1.5,
        "vehicle_length_m": 2.5,
        "vehicle_weight_t": 0.5,
    }
    high = {
        "vehicle_height_m": 4.5,
        "vehicle_width_m": 3.0,
        "vehicle_length_m": 20.0,
        "vehicle_weight_t": 40.0,
    }
    for edge in (low, high):
        r = await a.patch(f"/api/trips/{t}", edge)
        assert r.status_code == 200, r.text
        assert {k: r.json()[k] for k in edge} == edge


@pytest.mark.parametrize(
    "field,value",
    [
        ("vehicle_height_m", 5),
        ("vehicle_height_m", 1.4),
        ("vehicle_width_m", 3.1),
        ("vehicle_length_m", 20.5),
        ("vehicle_length_m", 2),
        ("vehicle_weight_t", 0),
        ("vehicle_weight_t", 40.1),
        ("vehicle_height_m", 3.123),
        ("vehicle_weight_t", 3.55),
    ],
)
async def test_out_of_range_or_too_precise_values_give_422(make_actor, field, value) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, vehicle_profile="camper")
    assert (await a.patch(f"/api/trips/{t}", {field: value})).status_code == 422
    assert (await a.post("/api/trips", {**NEW, field: value})).status_code == 422


async def test_null_clears_and_create_accepts_dimensions(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, vehicle_profile="camper", vehicle_height_m=3.0, vehicle_weight_t=3.5)
    got = (await a.get(f"/api/trips/{t}")).json()
    assert got["vehicle_height_m"] == 3.0 and got["vehicle_weight_t"] == 3.5
    assert got["vehicle_width_m"] is None
    r = await a.patch(f"/api/trips/{t}", {"vehicle_height_m": None})
    assert r.status_code == 200, r.text
    assert r.json()["vehicle_height_m"] is None and r.json()["vehicle_weight_t"] == 3.5


async def test_viewer_cannot_patch_dimensions(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    t = await _trip(a, vehicle_profile="camper", vehicle_height_m=3.0)
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    r = await viewer.patch(f"/api/trips/{t}", {"vehicle_height_m": 3.9})
    assert r.status_code == 403, r.text
    assert (await a.get(f"/api/trips/{t}")).json()["vehicle_height_m"] == 3.0
