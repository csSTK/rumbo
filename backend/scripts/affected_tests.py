"""Select the backend test targets affected by a set of changed files.

Usage (from backend/): git diff --name-only BASE...HEAD | uv run python scripts/affected_tests.py
Paths are relative to the repo root (stdin lines or arguments). Stdout is either `FULL` or a
space-separated list of pytest targets (`tests/<pkg>`), empty when nothing is affected. The reason
per target (or for FULL) goes to stderr.
"""

import ast
import sys
from collections.abc import Iterable
from pathlib import Path

FULL = "FULL"
SRC = "backend/src/rumbo/"
TESTS = "backend/tests/"
SCRIPTS = "backend/scripts/"
SCRIPTS_TESTS_PKG = "ci"
# Repo-root file read as text by tests/deploy; matched before the backend/ guard.
PROD_COMPOSE = "docker-compose.prod.yml"
PROD_COMPOSE_TESTS_PKG = "deploy"
# Files outside backend/ that tests read as text, and the test package that covers each.
EXTERNAL_TESTS_PKG = {
    PROD_COMPOSE: PROD_COMPOSE_TESTS_PKG,
    ".github/workflows/native.yml": SCRIPTS_TESTS_PKG,
    ".github/workflows/release.yml": SCRIPTS_TESTS_PKG,
    "frontend/nginx/app-links.sh": "deploy",
    "frontend/src/shared/offline/syncLabels.ts": "sync",
    "frontend/src/shared/rateCurrencies.ts": "budget",
}
FULL_FILES = {
    "backend/pyproject.toml",
    "backend/alembic.ini",
    "backend/uv.lock",
    "backend/pytest.ini",
    "backend/tox.ini",
    "backend/setup.cfg",
    "backend/scripts/affected_tests.py",
    "backend/src/rumbo/__init__.py",
    "backend/src/rumbo/config.py",
    "backend/src/rumbo/main.py",
    # Runtime and image definitions: a Python or image bump must run the whole suite.
    "backend/.python-version",
    "backend/Dockerfile",
    "backend/.dockerignore",
}
FULL_PREFIXES = ("backend/src/rumbo/common/", "backend/migrations/", "backend/tests/helpers/")


def full_reason(path: str) -> str | None:
    """Why this changed path forces the full suite, or None."""
    if path in FULL_FILES or path.startswith(FULL_PREFIXES):
        return path
    if path.startswith("backend/") and path.rsplit("/", 1)[-1] == "conftest.py":
        return path
    if path.startswith(TESTS) and "/" not in path[len(TESTS) :]:
        return f"{path} (top-level test file)"
    if path.startswith(SRC) and "/" not in path[len(SRC) :]:
        return f"{path} (top-level module without a feature package)"
    return None


def rumbo_imports(file: Path) -> set[str]:
    """Top-level rumbo packages (or modules) imported by a Python file."""
    try:
        tree = ast.parse(file.read_text(encoding="utf-8"))
    except SyntaxError, UnicodeDecodeError:
        return set()
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                parts = alias.name.split(".")
                if parts[0] == "rumbo" and len(parts) > 1:
                    found.add(parts[1])
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            parts = node.module.split(".")
            if parts[0] == "rumbo":
                if len(parts) > 1:
                    found.add(parts[1])
                else:
                    found.update(alias.name for alias in node.names)
    return found


def package_imports(root: Path, packages: set[str]) -> dict[str, set[str]]:
    """Map each package dir under root to the rumbo packages its files import."""
    graph: dict[str, set[str]] = {}
    for pkg in packages:
        deps: set[str] = set()
        for file in (root / pkg).rglob("*.py"):
            deps |= rumbo_imports(file)
        graph[pkg] = deps - {pkg}
    return graph


def import_graph(backend: Path) -> dict[str, set[str]]:
    """Map each feature package to the packages whose source it imports."""
    src = backend / "src" / "rumbo"
    packages = {p.name for p in src.iterdir() if p.is_dir() and not p.name.startswith("__")}
    graph = package_imports(src, packages)
    return {pkg: deps & packages for pkg, deps in graph.items()}


def test_import_graph(backend: Path) -> dict[str, set[str]]:
    """Map each tests/<pkg> dir to the rumbo packages its test files import."""
    tests = backend / "tests"
    if not tests.is_dir():
        return {}
    return package_imports(tests, {p.name for p in tests.iterdir() if p.is_dir()})


def affected(changed: Iterable[str], backend: Path) -> tuple[str, dict[str, str]]:
    """Return (`FULL`, {path: reason}) or ("", {target: reason}) with targets `tests/<pkg>`."""
    direct: dict[str, str] = {}
    for raw in changed:
        path = raw.strip().removeprefix("./")
        if path in EXTERNAL_TESTS_PKG:
            direct.setdefault(EXTERNAL_TESTS_PKG[path], path)
            continue
        if not path.startswith("backend/"):
            continue
        reason = full_reason(path)
        if reason:
            return FULL, {reason: "forces the full suite"}
        for prefix in (SRC, TESTS):
            if path.startswith(prefix):
                direct.setdefault(path[len(prefix) :].split("/", 1)[0], path)
        if path.startswith(SCRIPTS):
            # Scripts import no feature package, so only their own tests (tests/ci) are selected.
            direct.setdefault(SCRIPTS_TESTS_PKG, path)
    graph = import_graph(backend)
    reasons: dict[str, str] = {pkg: f"changed: {path}" for pkg, path in direct.items()}
    queue = list(direct)
    while queue:
        changed_pkg = queue.pop()
        for pkg, deps in graph.items():
            if changed_pkg in deps and pkg not in reasons:
                reasons[pkg] = f"imports {changed_pkg}"
                queue.append(pkg)
    closure = set(reasons)
    for test_pkg, deps in sorted(test_import_graph(backend).items()):
        hit = sorted(deps & closure)
        if test_pkg not in reasons and hit:
            reasons[test_pkg] = f"tests import {hit[0]}"
    targets = {
        f"tests/{pkg}": why
        for pkg, why in sorted(reasons.items())
        if (backend / "tests" / pkg).is_dir()
    }
    return "", targets


def main(argv: list[str]) -> int:
    changed = argv or sys.stdin.read().splitlines()
    backend = Path(__file__).resolve().parents[1]
    mode, reasons = affected(changed, backend)
    if mode == FULL:
        print(f"FULL: {next(iter(reasons))}", file=sys.stderr)
        print(FULL)
        return 0
    for target, why in reasons.items():
        print(f"{target}: {why}", file=sys.stderr)
    if not reasons:
        print("no backend tests affected", file=sys.stderr)
    print(" ".join(reasons))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
