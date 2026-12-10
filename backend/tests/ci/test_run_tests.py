import importlib.util
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location(
    "run_tests", Path(__file__).resolve().parents[2] / "scripts" / "run_tests.py"
)
assert _spec and _spec.loader
mod = importlib.util.module_from_spec(_spec)
sys.modules["run_tests"] = mod
_spec.loader.exec_module(mod)


@pytest.fixture
def backend(tmp_path: Path) -> Path:
    root = tmp_path / "backend"
    files = {
        "src/rumbo/budget/service.py": "X = 1\n",
        "src/rumbo/trips/service.py": "X = 1\n",
        "src/rumbo/bookings/service.py": "from rumbo import budget\n",
        "src/rumbo/common/db.py": "X = 1\n",
        "tests/deploy/test_a.py": "X = 1\n",
        "tests/budget/test_a.py": "X = 1\n",
        "tests/bookings/test_a.py": "X = 1\n",
        "tests/trips/test_a.py": "X = 1\n",
    }
    for rel, text in files.items():
        f = root / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text)
    return root


class FakeRun:
    """Stands in for subprocess.run at the script boundary; records pytest calls."""

    def __init__(
        self, diff: list[str], status: str = "", diff_rc: int = 0, pytest_rc: int = 0
    ) -> None:
        self.diff, self.status, self.diff_rc, self.pytest_rc = diff, status, diff_rc, pytest_rc
        self.pytest_calls: list[list[str]] = []
        self.commands: list[list[str]] = []

    def __call__(self, cmd: list[str], **_: Any) -> Any:
        if cmd[0] == "git" and "diff" in cmd:
            return SimpleNamespace(returncode=self.diff_rc, stdout="\n".join(self.diff))
        if cmd[0] == "git":
            return SimpleNamespace(returncode=0, stdout=self.status)
        args = cmd[3:]  # after: python -m pytest
        self.pytest_calls.append(args[2:] if args[:2] == ["-n", "auto"] else args)
        self.commands.append(cmd)
        return SimpleNamespace(returncode=self.pytest_rc)


def test_frontend_only_change_does_not_run_pytest(backend: Path) -> None:
    run = FakeRun(["frontend/src/app/x.ts"])
    assert mod.main([], run, backend) == 0
    assert run.pytest_calls == []


def test_gate_selects_import_closure(backend: Path) -> None:
    run = FakeRun(["backend/src/rumbo/budget/service.py"])
    assert mod.main([], run, backend) == 0
    assert run.pytest_calls == [["tests/bookings", "tests/budget"]]


def test_prod_compose_change_runs_tests_deploy_in_default_mode(backend: Path) -> None:
    run = FakeRun(["docker-compose.prod.yml"])
    assert mod.main([], run, backend) == 0
    assert run.pytest_calls == [["tests/deploy"]]


def test_direct_selects_only_changed_package(backend: Path) -> None:
    run = FakeRun(["backend/src/rumbo/budget/service.py"])
    assert mod.main(["--direct"], run, backend) == 0
    assert run.pytest_calls == [["tests/budget"]]


def test_direct_frontend_only_does_not_run_pytest(backend: Path) -> None:
    run = FakeRun(["frontend/a.ts"])
    assert mod.main(["--direct"], run, backend) == 0
    assert run.pytest_calls == []


@pytest.mark.parametrize("flags", [[], ["--direct"]])
@pytest.mark.parametrize("path", ["backend/src/rumbo/common/db.py", "backend/tests/conftest.py"])
def test_full_triggers_run_full_suite(backend: Path, flags: list[str], path: str) -> None:
    run = FakeRun([path])
    mod.main(flags, run, backend)
    assert run.pytest_calls == [[]]


def test_all_runs_full_suite_without_changes(backend: Path) -> None:
    run = FakeRun([])
    mod.main(["--all"], run, backend)
    assert run.pytest_calls == [[]]


def test_uncommitted_and_untracked_files_count(backend: Path) -> None:
    status = " M backend/src/rumbo/trips/service.py\0?? backend/tests/budget/test_new.py\0"
    run = FakeRun([], status=status)
    mod.main(["--direct"], run, backend)
    assert run.pytest_calls == [["tests/budget", "tests/trips"]]


def test_rename_counts_source_and_target_packages(backend: Path) -> None:
    status = "R  backend/src/rumbo/trips/b.py\0backend/src/rumbo/budget/a.py\0"
    run = FakeRun([], status=status)
    mod.main(["--direct"], run, backend)
    assert run.pytest_calls == [["tests/budget", "tests/trips"]]


def test_failed_git_diff_runs_full_suite(backend: Path) -> None:
    run = FakeRun([], diff_rc=128)
    mod.main([], run, backend)
    assert run.pytest_calls == [[]]


def test_pytest_args_after_double_dash_and_exit_code_pass_through(backend: Path) -> None:
    run = FakeRun(["backend/src/rumbo/trips/service.py"], pytest_rc=3)
    assert mod.main(["--direct", "--", "-x", "-k", "foo"], run, backend) == 3
    assert run.pytest_calls == [["tests/trips", "-x", "-k", "foo"]]


def test_custom_base_is_used_for_diff(backend: Path) -> None:
    seen: list[list[str]] = []

    def run(cmd: list[str], **kw: Any) -> Any:
        seen.append(cmd)
        return FakeRun([])(cmd, **kw)

    mod.main(["--base", "main"], run, backend)
    assert "main...HEAD" in seen[0]
    assert "--no-renames" in seen[0]


def test_changed_files_in_real_temp_git_repo(tmp_path: Path) -> None:
    def git(*a: str) -> None:
        subprocess.run(["git", "-C", str(tmp_path), *a], check=True, capture_output=True)  # noqa: S603, S607

    git("init", "-q", "-b", "dev")
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "t")
    (tmp_path / "a.txt").write_text("1")
    git("add", ".")
    git("commit", "-qm", "base")
    git("checkout", "-qb", "feat")
    (tmp_path / "b.txt").write_text("1")
    git("add", ".")
    git("commit", "-qm", "b")
    (tmp_path / "a.txt").write_text("2")
    (tmp_path / "c.txt").write_text("1")
    assert sorted(mod.changed_files("dev", tmp_path) or []) == ["a.txt", "b.txt", "c.txt"]
    assert mod.changed_files("nope", tmp_path) is None


def test_pytest_runs_in_parallel_by_default_in_every_mode(backend: Path) -> None:
    for flags in ([], ["--direct"], ["--all"]):
        run = FakeRun(["backend/src/rumbo/trips/service.py"])
        mod.main(flags, run, backend)
        assert run.commands[0][3:5] == ["-n", "auto"], flags


@pytest.mark.parametrize(
    "override", [["-n", "0"], ["-n2"], ["--numprocesses=0"], ["-p", "x", "-n", "0"]]
)
def test_pytest_args_can_override_parallelism(backend: Path, override: list[str]) -> None:
    run = FakeRun(["backend/src/rumbo/trips/service.py"])
    mod.main(["--direct", "--", *override], run, backend)
    assert "auto" not in run.commands[0]
    assert run.commands[0][3:] == ["tests/trips", *override]
