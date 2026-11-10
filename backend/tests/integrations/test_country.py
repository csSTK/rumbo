import pytest

from rumbo.integrations.country import country_for_point, normalize_country


@pytest.mark.parametrize(
    ("lon", "lat", "expected"),
    [
        (2.35, 48.85, "FR"),
        (-9.1, 38.7, "PT"),
        (4.9, 52.37, "NL"),
        (6.13, 49.61, "LU"),
        (13.4, 52.5, "DE"),
        (18.41, 43.86, "BA"),  # Sarajevo
        (15.98, 45.81, "HR"),  # Zagreb
        (16.44, 43.51, "HR"),  # Split
        (14.51, 46.06, "SI"),  # Ljubljana
        (21.43, 42.0, "MK"),  # Skopje
        (19.26, 42.44, "ME"),  # Podgorica
        (9.52, 47.14, "LI"),  # Vaduz
        (1.52, 42.51, "AD"),  # Andorra la Vella
        (12.45, 43.94, "SM"),  # San Marino
        (20.46, 44.82, "RS"),  # Belgrade
        (21.90, 43.32, "RS"),  # Nis
        (19.84, 45.25, "RS"),  # Novi Sad
        (21.17, 42.66, None),  # Pristina: Kosovo has no zone of its own, never RS
        (20.89, 42.21, None),  # Prizren
        (7.42, 43.73, "MC"),  # Monaco
        (12.453, 41.903, "VA"),  # Vatican
        (-30.0, 30.0, None),  # open ocean
    ],
)
def test_country_for_point(lon: float, lat: float, expected: str | None) -> None:
    assert country_for_point(lon, lat) == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("fr", "FR"),
        (" DE ", "DE"),
        ("FRA", None),
        ("", None),
        (None, None),
        (5, None),
        ("1A", None),
    ],
)
def test_normalize_country(value: object, expected: str | None) -> None:
    assert normalize_country(value) == expected
