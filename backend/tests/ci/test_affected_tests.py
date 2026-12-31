import importlib.util
import sys
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "affected_tests", Path(__file__).resolve().parents[2] / "scripts" / "affected_tests.py"
)
assert _spec and _spec.loader
mod = importlib.util.module_from_spec(_spec)
sys.modules["affected_tests"] = mod
_spec.loader.exec_module(mod)


@pytest.fixture
def backend(tmp_path: Path) -> Path:
    src = tmp_path / "src" / "rumbo"
    files = {
        "integrations/routing/ors.py": "X = 1\n",
        "trips/service.py": "from rumbo.integrations.routing import ors\n",
        "planner/service.py": "from rumbo.trips import service\nimport rumbo.common.db\n",
        "bookings/service.py": "from rumbo import budget\n",
        "budget/service.py": "X = 1\n",
        "common/db.py": "X = 1\n",
        "pois/service.py": "X = 1\n",
        "notags/x.py": "X = 1\n",
        "multi/a.py": "from rumbo import (\n    ex1,\n    ex2,\n)\n",
        "ex1/x.py": "X = 1\n",
        "ex2/x.py": "X = 1\n",
        "ex3/x.py": "X = 1\n",
        "ex4/x.py": "X = 1\n",
        "multi/b.py": "from rumbo import ex3, ex4\n",
    }
    for rel, text in files.items():
        f = src / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text)
    (src / "jobs").mkdir()
    (src / "jobs" / "registry.py").write_text("X = 1\n")
    for pkg in (
        "multi",
        "jobs",
        "integrations",
        "trips",
        "planner",
        "bookings",
        "budget",
        "pois",
        "ci",
        "deploy",
        "sync",
    ):
        (tmp_path / "tests" / pkg).mkdir(parents=True)
    (tmp_path / "tests" / "bookings" / "test_jobs.py").write_text(
        "from rumbo.jobs import registry\n"
    )
    return tmp_path


def run(backend: Path, *paths: str) -> list[str] | str:
    mode, reasons = mod.affected(paths, backend)
    return mode or list(reasons)


def test_single_feature_change_selects_its_dir(backend: Path) -> None:
    assert run(backend, "backend/src/rumbo/pois/service.py") == ["tests/pois"]


def test_test_only_change_selects_its_dir(backend: Path) -> None:
    assert run(backend, "backend/tests/pois/test_x.py") == ["tests/pois"]


def test_reverse_import_is_transitive(backend: Path) -> None:
    got = run(backend, "backend/src/rumbo/integrations/routing/ors.py")
    assert got == ["tests/integrations", "tests/planner", "tests/trips"]


def test_from_rumbo_import_package_counts(backend: Path) -> None:
    assert run(backend, "backend/src/rumbo/budget/service.py") == [
        "tests/bookings",
        "tests/budget",
    ]


@pytest.mark.parametrize(
    "path",
    [
        "backend/pyproject.toml",
        "backend/uv.lock",
        "backend/alembic.ini",
        "backend/src/rumbo/config.py",
        "backend/src/rumbo/main.py",
        "backend/src/rumbo/common/db.py",
        "backend/migrations/versions/abc.py",
        "backend/tests/conftest.py",
        "backend/tests/trips/conftest.py",
        "backend/pytest.ini",
        "backend/scripts/affected_tests.py",
        "backend/tests/helpers/factories.py",
        "backend/tests/test_money.py",
        "backend/src/rumbo/worker.py",
    ],
)
def test_full_triggers(backend: Path, path: str) -> None:
    assert run(backend, "backend/src/rumbo/pois/service.py", path) == "FULL"


def test_non_backend_paths_are_ignored(backend: Path) -> None:
    assert run(backend, "frontend/src/app.tsx", "docs/CODE_MAP.md", "README.md") == []


def test_other_backend_files_are_ignored(backend: Path) -> None:
    assert run(backend, "backend/README.md") == []


def test_script_change_selects_tests_ci(backend: Path) -> None:
    assert run(backend, "backend/scripts/run_tests.py") == ["tests/ci"]


def test_any_backend_script_change_selects_tests_ci(backend: Path) -> None:
    assert run(backend, "backend/scripts/gen_zone_countries.py") == ["tests/ci"]


def test_empty_input_gives_empty_selection(backend: Path) -> None:
    assert run(backend) == []


def test_nonexistent_test_dir_is_dropped(backend: Path) -> None:
    assert run(backend, "backend/src/rumbo/notags/x.py") == []


def test_cli_prints_targets_on_stdout_and_reasons_on_stderr(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert mod.main(["backend/src/rumbo/pois/service.py"]) == 0
    out = capsys.readouterr()
    assert "tests/pois" in out.out.split()
    assert "tests/pois: changed" in out.err


def test_cli_prints_full(capsys: pytest.CaptureFixture[str]) -> None:
    assert mod.main(["backend/uv.lock"]) == 0
    out = capsys.readouterr()
    assert out.out.strip() == "FULL"
    assert "backend/uv.lock" in out.err


def test_test_side_import_selects_tests_of_other_package(backend: Path) -> None:
    assert run(backend, "backend/src/rumbo/jobs/registry.py") == ["tests/bookings", "tests/jobs"]


def test_multi_name_and_parenthesised_from_rumbo_import(backend: Path) -> None:
    for pkg in ("ex1", "ex2", "ex3", "ex4"):
        assert run(backend, f"backend/src/rumbo/{pkg}/x.py") == ["tests/multi"]


@pytest.mark.parametrize(
    "path",
    [
        "backend/.python-version",
        "backend/Dockerfile",
        "backend/.dockerignore",
    ],
)
def test_runtime_defining_backend_files_trigger_full(backend: Path, path: str) -> None:
    assert run(backend, "backend/src/rumbo/pois/service.py", path) == "FULL"


def test_prod_compose_change_selects_tests_deploy(backend: Path) -> None:
    assert run(backend, "docker-compose.prod.yml") == ["tests/deploy"]


def test_prod_compose_change_with_backend_change_selects_both(backend: Path) -> None:
    assert run(backend, "backend/src/rumbo/pois/service.py", "docker-compose.prod.yml") == [
        "tests/deploy",
        "tests/pois",
    ]


@pytest.mark.parametrize("path", [".github/workflows/native.yml", ".github/workflows/release.yml"])
def test_native_and_release_workflow_change_selects_tests_ci(backend: Path, path: str) -> None:
    assert run(backend, path) == ["tests/ci"]


def test_app_links_script_change_selects_tests_deploy(backend: Path) -> None:
    assert run(backend, "frontend/nginx/app-links.sh") == ["tests/deploy"]


def test_sync_labels_change_selects_tests_sync(backend: Path) -> None:
    assert run(backend, "frontend/src/shared/offline/syncLabels.ts") == ["tests/sync"]


def test_rate_currencies_change_selects_tests_budget(backend: Path) -> None:
    assert "tests/budget" in run(backend, "frontend/src/shared/rateCurrencies.ts")


def test_every_external_file_is_in_the_ci_backend_filter() -> None:
    # A file the mapping reads but the filter lacks would skip the backend job on its own change.
    for path in mod.EXTERNAL_TESTS_PKG:
        assert f"- '{path}'" in _ci_filter("backend"), path


def _ci_filter(name: str) -> str:
    ci = (Path(__file__).resolve().parents[3] / ".github" / "workflows" / "ci.yml").read_text()
    start = ci.index(f"            {name}:\n")
    nxt = [ci.find(f"            {n}:\n", start + 1) for n in ("frontend", "docker", "scripts")]
    return ci[start : min(i for i in nxt if i > start)]


@pytest.mark.parametrize(
    "path",
    [
        ".github/workflows/native.yml",
        ".github/workflows/release.yml",
        "frontend/nginx/app-links.sh",
        "frontend/src/shared/offline/syncLabels.ts",
        "frontend/src/shared/rateCurrencies.ts",
    ],
)
def test_ci_backend_filter_lists_files_that_tests_read(path: str) -> None:
    assert f"- '{path}'" in _ci_filter("backend")
