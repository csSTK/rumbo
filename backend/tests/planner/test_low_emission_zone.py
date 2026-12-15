"""low_emission_zone: a driving leg whose stored zone snapshot lists zones warns once per day."""

import uuid

from rumbo.planner import feasibility as f

D0, D1 = uuid.uuid4(), uuid.uuid4()
A, B, C = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()

BARCELONA = {"osm_ref": "relation/1", "name": "ZBE Barcelona", "country_code": "ES",
             "website": "https://zbe.example"}  # fmt: skip
PARIS = {"osm_ref": "relation/2", "name": "ZFE Paris", "country_code": "FR", "website": None}


def _days() -> list[f.DayData]:
    return [f.DayData(id=D0, position=0), f.DayData(id=D1, position=1)]


def _stops() -> list[f.StopData]:
    return [
        f.StopData(id=A, day_id=D0, position=0, name="A"),
        f.StopData(id=B, day_id=D0, position=1, name="B"),
        f.StopData(id=C, day_id=D1, position=0, name="C"),
    ]


def _leg(zones, mode: str = "drive", a=A, b=B, **kw) -> f.LegData:  # type: ignore[no-untyped-def]
    return f.LegData(a, b, mode, 50_000, 3600, low_emission_zones=zones, **kw)


def _check(legs: list[f.LegData], **trip_kw) -> list[f.Issue]:  # type: ignore[no-untyped-def]
    return f.check_low_emission_zone(f.TripData(**trip_kw), _days(), _stops(), legs)


def test_zone_on_a_driving_leg_warns_with_day_zones_and_countries() -> None:
    (i,) = _check([_leg([BARCELONA])])
    assert i.code == "low_emission_zone" and i.severity == "warning"
    assert i.day_id == D0
    assert i.params == {"day": 1, "zones": [{"name": "ZBE Barcelona", "country_code": "ES"}],
                        "countries": ["ES"]}  # fmt: skip
    assert "ZBE Barcelona" in i.message


def test_empty_snapshot_gives_no_issue() -> None:
    assert _check([_leg([])]) == []


def test_unknown_snapshot_gives_no_issue() -> None:
    assert _check([_leg(None)]) == []


def test_city_trip_gives_no_issue_through_run_checks() -> None:
    legs = [_leg([BARCELONA])]
    trip = f.TripData(travel_style="city_trip")
    out = f.run_checks(trip, _days(), _stops(), legs)
    assert "low_emission_zone" not in {i.code for i in out}
    road = f.run_checks(f.TripData(travel_style="road_trip"), _days(), _stops(), legs)
    assert "low_emission_zone" in {i.code for i in road}


def test_walk_leg_gives_no_issue() -> None:
    assert _check([_leg([BARCELONA], mode="walk")]) == []


def test_two_zones_in_two_countries_on_one_day_give_one_issue() -> None:
    (i,) = _check([_leg([BARCELONA]), _leg([PARIS, BARCELONA])])
    assert i.params["countries"] == ["ES", "FR"]
    assert i.params["zones"] == [
        {"name": "ZBE Barcelona", "country_code": "ES"},
        {"name": "ZFE Paris", "country_code": "FR"},
    ]


def test_zones_on_two_days_give_one_issue_each() -> None:
    out = _check([_leg([BARCELONA]), _leg([PARIS], a=B, b=C)])
    assert [(i.day_id, i.params["day"]) for i in out] == [(D0, 1), (D1, 2)]


def test_origin_legs_count_toward_their_stop_day() -> None:
    start = _leg([BARCELONA], a=None, b=A, origin_end="start")
    end = _leg([PARIS], a=C, b=None, origin_end="end")
    out = _check([start, end])
    assert [(i.day_id, i.params["countries"]) for i in out] == [(D0, ["ES"]), (D1, ["FR"])]
