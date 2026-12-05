import ast
import importlib
import inspect
from pathlib import Path

import rumbo.trips as trips_pkg

TRIPS_DIR = Path(trips_pkg.__file__).parent


def _tree(name: str) -> ast.Module:
    return ast.parse((TRIPS_DIR / name).read_text(encoding="utf-8"))


def test_stay_order_exposes_public_renumbering_helpers() -> None:
    module = importlib.import_module("rumbo.trips.stay_order")
    assert inspect.iscoroutinefunction(module.live_stays)
    assert inspect.iscoroutinefunction(module.resequence_stays)


def test_itinerary_service_has_no_function_level_imports() -> None:
    tree = _tree("itinerary_service.py")
    nested = [
        node.lineno
        for func in ast.walk(tree)
        if isinstance(func, (ast.FunctionDef, ast.AsyncFunctionDef))
        for node in ast.walk(func)
        if isinstance(node, (ast.Import, ast.ImportFrom))
    ]
    assert nested == []


def test_itinerary_service_imports_stay_order_at_module_level() -> None:
    tree = _tree("itinerary_service.py")
    module_imports = {
        alias.name
        for node in tree.body
        if isinstance(node, ast.ImportFrom) and node.module == "rumbo.trips.stay_order"
        for alias in node.names
    }
    assert {"live_stays", "resequence_stays"} <= module_imports


def test_itinerary_service_does_not_import_stays_service() -> None:
    tree = _tree("itinerary_service.py")
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            assert node.module != "rumbo.trips.stays_service"
        if isinstance(node, ast.Import):
            assert all(alias.name != "rumbo.trips.stays_service" for alias in node.names)
