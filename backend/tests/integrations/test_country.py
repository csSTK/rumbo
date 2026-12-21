import pytest

from rumbo.integrations.country import country_for_point, known_country, normalize_country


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
        (21.17, 42.66, "XK"),  # Pristina: Kosovo shares Serbia's time zone
        (20.74, 42.21, "XK"),  # Prizren
        (20.87, 42.89, "XK"),  # Mitrovica
        (20.29, 42.66, "XK"),  # Peja
        (20.43, 42.38, "XK"),  # Gjakova
        (21.47, 42.37, "XK"),  # Gjilan
        (20.51, 43.14, "RS"),  # Novi Pazar
        (20.34, 42.99, "RS"),  # Tutin
        (21.27, 43.14, "RS"),  # Kursumlija
        (20.63, 43.29, "RS"),  # Raska
        (21.65, 42.31, "RS"),  # Presevo
        (21.90, 42.55, "RS"),  # Vranje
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


def test_xk_polygon_data_is_small_and_closed() -> None:
    from rumbo.integrations.country import _XK_RINGS

    assert _XK_RINGS and all(len(ring) >= 4 for ring in _XK_RINGS)
    assert sum(len(ring) for ring in _XK_RINGS) < 500


LISBON = (-9.14, 38.72)
OPEN_SEA = (-30.0, -30.0)


@pytest.mark.parametrize(
    ("code", "point", "expected"),
    [
        ("PT", OPEN_SEA, "PT"),
        ("pt", OPEN_SEA, "PT"),
        (" de ", OPEN_SEA, "DE"),
        ("ZZ", LISBON, "PT"),
        ("zz", LISBON, "PT"),
        ("", LISBON, "PT"),
        (None, LISBON, "PT"),
        ("XYZ", LISBON, "PT"),
        ("ZZ", OPEN_SEA, None),
        ("", OPEN_SEA, None),
        (None, OPEN_SEA, None),
        (None, None, None),
        ("ZZ", None, None),
        ("fr", None, "FR"),
    ],
)
def test_known_country(
    code: object, point: tuple[float, float] | None, expected: str | None
) -> None:
    assert known_country(code, point) == expected
