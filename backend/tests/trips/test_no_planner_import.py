import pathlib

import rumbo.trips


def test_trips_package_does_not_import_planner() -> None:
    root = pathlib.Path(rumbo.trips.__file__).parent
    offenders = [
        p.name
        for p in root.rglob("*.py")
        if any(
            line.lstrip().startswith(("from rumbo.planner", "import rumbo.planner"))
            for line in p.read_text().splitlines()
        )
    ]
    assert offenders == []
