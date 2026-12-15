import pytest

from rumbo.integrations.geocoding.base import GeocodedPlace
from rumbo.planner.plausibility import (
    MAX_ALTERNATIVES,
    Destination,
    check_place,
    distance_to_bbox_km,
    name_matches,
)
from rumbo.planner.schemas import DraftLodging, DraftProposal, DraftStay, DraftStop


def place(name: str, lon: float, lat: float, ref: str | None = None) -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=lon,
        latitude=lat,
        address=None,
        country_code="PT",
        timezone="Europe/Lisbon",
        category=None,
        external_ref=ref or f"{name}-{lon}-{lat}",
    )


LISBON = Destination(longitude=-9.14, latitude=38.72, bbox=(-9.23, 38.69, -9.09, 38.80))
LISBON_POINT = Destination(longitude=-9.14, latitude=38.72)


def test_city_trip_match_far_outside_bbox_is_flagged() -> None:
    far = place("Belem Tower", -73.9, 40.7)
    result = check_place("Belem Tower", far, [], travel_style="city_trip", destination=LISBON)
    assert result.needs_check and result.reason == "too_far"


def test_city_trip_match_near_bbox_is_not_flagged() -> None:
    # ~10 km outside the box: under the 30 km tolerance.
    near = place("Belem Tower", -9.0, 38.75)
    result = check_place("Belem Tower", near, [], travel_style="city_trip", destination=LISBON)
    assert not result.needs_check and result.reason is None


def test_city_trip_without_bbox_uses_point_distance() -> None:
    near = place("Sintra Palace", -9.39, 38.80)  # ~25 km
    far = place("Sintra Palace", -8.0, 38.72)  # ~110 km
    args = {"travel_style": "city_trip", "destination": LISBON_POINT}
    assert not check_place("Sintra Palace", near, [], **args).needs_check
    assert check_place("Sintra Palace", far, [], **args).reason == "too_far"


@pytest.mark.parametrize("style", ["road_trip", "backpacking"])
def test_journey_flags_more_than_800_km_from_previous(style: str) -> None:
    madrid = place("Plaza Mayor", -3.7, 40.4)
    paris = place("Plaza Mayor", 2.35, 48.85)  # ~1050 km from Madrid
    args = {"travel_style": style, "destination": LISBON_POINT, "previous": (-3.7, 40.4)}
    assert not check_place("Plaza Mayor", madrid, [], **args).needs_check
    assert check_place("Plaza Mayor", paris, [], **args).reason == "too_far"


def test_first_place_is_measured_against_the_destination() -> None:
    far = place("Plaza Mayor", 2.35, 48.85)  # ~1450 km from Lisbon
    near = place("Plaza Mayor", -3.7, 40.4)  # ~500 km
    args = {"travel_style": "road_trip", "destination": LISBON_POINT, "previous": None}
    assert check_place("Plaza Mayor", far, [], **args).reason == "too_far"
    assert not check_place("Plaza Mayor", near, [], **args).needs_check


def test_no_destination_and_no_previous_cannot_be_too_far() -> None:
    far = place("Plaza Mayor", 100.0, 10.0)
    assert not check_place(
        "Plaza Mayor", far, [], travel_style="road_trip", destination=None
    ).needs_check


def test_name_mismatch_is_flagged() -> None:
    got = place("Hotel Sacher", -9.14, 38.72)
    result = check_place(
        "Pastelaria Versailles", got, [], travel_style="city_trip", destination=LISBON
    )
    assert result.needs_check and result.reason == "name_mismatch"


@pytest.mark.parametrize(
    ("hint", "name"),
    [
        ("Café Münchner", "CAFE MUNCHNER Bar"),
        ("Sao Joao", "São João Church"),
        ("Ǆ Gate", "dž gate"),
        ("the Old Town", "Old Town Square"),
    ],
)
def test_accent_and_case_variants_match(hint: str, name: str) -> None:
    assert name_matches(hint, name)


def test_short_tokens_are_ignored_and_a_hint_without_tokens_is_not_judged() -> None:
    assert not name_matches("Le Louvre", "Le Musee")  # only "louvre" counts
    assert name_matches("A B", "Anything")


def test_alternatives_are_capped_and_exclude_the_chosen_place() -> None:
    chosen = place("Hotel Sacher", -9.14, 38.72, "chosen")
    others = [chosen] + [
        place(f"Versailles {i}", -9.14, 38.72 + i / 1000, f"o{i}") for i in range(9)
    ]
    result = check_place(
        "Pastelaria Versailles", chosen, others, travel_style="city_trip", destination=LISBON
    )
    # chosen has no "versailles" token -> mismatch; alternatives skip it and stop at five.
    assert len(result.alternatives) == MAX_ALTERNATIVES
    assert all(a.external_ref != "chosen" for a in result.alternatives)


def test_clean_place_has_no_alternatives() -> None:
    ok = place("Belem Tower", -9.2, 38.69)
    result = check_place(
        "Belem Tower", ok, [place("Other", 0, 0)], travel_style="city_trip", destination=LISBON
    )
    assert result.alternatives == []


def test_distance_to_bbox_inside_zero_and_antimeridian_crossing() -> None:
    assert distance_to_bbox_km(-9.15, 38.7, (-9.23, 38.69, -9.09, 38.8)) == 0
    fiji = (176.0, -19.0, -178.0, -16.0)
    assert distance_to_bbox_km(179.0, -17.0, fiji) == 0
    assert distance_to_bbox_km(-179.0, -17.0, fiji) == 0
    assert 0 < distance_to_bbox_km(-175.0, -17.0, fiji) < 400


ALT = {
    "place_id": "00000000-0000-0000-0000-000000000001",
    "name": "A",
    "longitude": 1,
    "latitude": 2,
    "country": "PT",
}


def test_stored_proposal_without_the_new_fields_still_validates() -> None:
    proposal = DraftProposal.model_validate(
        {
            "days": [{"stops": [{"name": "X", "unresolved": True}]}],
            "stays": [{"name": "S", "unresolved": True, "nights": 1}],
        }
    )
    stop = proposal.days[0].stops[0]
    assert stop.check_place is None and stop.alternatives == []
    assert proposal.stays[0].check_place is None


def test_check_fields_validate_on_stop_stay_and_lodging() -> None:
    stop = DraftStop.model_validate(
        {"name": "X", "unresolved": True, "check_place": "too_far", "alternatives": [ALT]}
    )
    assert stop.alternatives[0].country == "PT"
    lodging = DraftLodging.model_validate(
        {
            "name": "L",
            "place_id": ALT["place_id"],
            "first_night": 0,
            "last_night": 0,
            "check_place": "name_mismatch",
        }
    )
    stay = DraftStay.model_validate(
        {"name": "S", "unresolved": True, "nights": 1, "lodgings": [], "alternatives": [ALT]}
    )
    assert lodging.check_place == "name_mismatch" and len(stay.alternatives) == 1


def test_more_than_five_alternatives_or_unknown_reason_is_rejected() -> None:
    with pytest.raises(ValueError):
        DraftStop.model_validate({"name": "X", "unresolved": True, "alternatives": [ALT] * 6})
    with pytest.raises(ValueError):
        DraftStop.model_validate({"name": "X", "unresolved": True, "check_place": "bogus"})
