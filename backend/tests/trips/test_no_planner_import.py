import ast
import pathlib

import pytest

import rumbo.trips

PLANNER = "rumbo.planner"


def _resolve(module: str | None, level: int, importing: str, is_package: bool) -> str:
    """Absolute module name of a relative or absolute import.

    `importing` is the dotted name of the importing module. For a package's `__init__.py` the
    package itself is the base of relative imports (`from . import x` in rumbo/trips/__init__.py
    means rumbo.trips.x), so all its segments count, not all but the last.
    """
    if level == 0:
        return module or ""
    package = importing.split(".") if is_package else importing.split(".")[:-1]
    base = package[: len(package) - (level - 1)]
    return ".".join([*base, *([module] if module else [])])


def _is_planner(name: str) -> bool:
    return name == PLANNER or name.startswith(PLANNER + ".")


def planner_imports(source: str, importing: str, is_package: bool = False) -> list[str]:
    """Every import in `source` that reaches rumbo.planner, in any form.

    Covers `import rumbo.planner[.x]`, `from rumbo.planner[.x] import y`,
    `from rumbo import planner` (also with `as`), relative forms (`from ..planner import y`)
    and imports inside functions.
    """
    found: list[str] = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            found.extend(alias.name for alias in node.names if _is_planner(alias.name))
        elif isinstance(node, ast.ImportFrom):
            target = _resolve(node.module, node.level, importing, is_package)
            if _is_planner(target):
                found.append(target)
            elif target == "rumbo":
                found.extend(
                    f"{target}.{alias.name}" for alias in node.names if alias.name == "planner"
                )
    return found


def planner_offenders(trips_dir: pathlib.Path) -> list[str]:
    """File names under `trips_dir` (the rumbo/trips package) that import rumbo.planner."""
    offenders = []
    for path in trips_dir.rglob("*.py"):
        # Dotted module name from the package root, e.g. rumbo.trips.service (rumbo is src/rumbo).
        parts = list(path.relative_to(trips_dir.parent.parent).with_suffix("").parts)
        is_package = parts[-1] == "__init__"
        if is_package:
            parts = parts[:-1]
        if planner_imports(path.read_text(), ".".join(parts), is_package):
            offenders.append(path.name)
    return offenders


def test_trips_package_does_not_import_planner() -> None:
    assert planner_offenders(pathlib.Path(rumbo.trips.__file__).parent) == []


def test_scan_reports_relative_planner_import_in_trips_tree(tmp_path: pathlib.Path) -> None:
    trips = tmp_path / "rumbo" / "trips"
    trips.mkdir(parents=True)
    (trips / "__init__.py").write_text("")
    (trips / "service.py").write_text("from ..planner import x\n")
    (trips / "legs.py").write_text("from ..bookings import transport_days\n")
    assert planner_offenders(trips) == ["service.py"]


@pytest.mark.parametrize(
    "source",
    [
        "import rumbo.planner",
        "import rumbo.planner.transport as t",
        "from rumbo.planner import service",
        "from rumbo.planner.transport import DayTransport",
        "from rumbo import planner",
        "from rumbo import planner as p",
        "from rumbo import config, planner",
        "def f():\n    from rumbo import planner\n",
        "from ..planner import service",
    ],
)
def test_detects_every_form_of_planner_import(source: str) -> None:
    assert planner_imports(source, "rumbo.trips.service") != []


@pytest.mark.parametrize(
    "source",
    [
        "import rumbo.bookings.transport_windows",
        "from rumbo import config",
        "from rumbo.planner_docs import x",
        "import rumbo.plannerx",
        "from ..bookings import transport_days",
    ],
)
def test_ignores_imports_that_are_not_planner(source: str) -> None:
    assert planner_imports(source, "rumbo.trips.service") == []


@pytest.mark.parametrize(
    "source",
    [
        "from .. import planner",
        "from ..planner import service",
    ],
)
def test_detects_relative_planner_import_from_package_init(source: str) -> None:
    assert planner_imports(source, "rumbo.trips", is_package=True) != []


@pytest.mark.parametrize(
    "source",
    [
        "from .planner import service",
        "from . import planner",
    ],
)
def test_ignores_trips_subpackage_named_planner_from_package_init(source: str) -> None:
    assert planner_imports(source, "rumbo.trips", is_package=True) == []
