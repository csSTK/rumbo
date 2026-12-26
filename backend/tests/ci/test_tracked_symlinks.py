"""No tracked symlinks: Portainer refuses to clone a repository that contains one (rumbo-punr)."""

import subprocess
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS = ROOT / ".github" / "workflows"
SCRIPT = ROOT / "scripts" / "check-symlinks.sh"


def _load(name: str) -> dict[str, Any]:
    return yaml.safe_load((WORKFLOWS / name).read_text())  # type: ignore[no-any-return]


def _check(repo: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603
        ["bash", str(SCRIPT), str(repo)],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
    )


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)  # noqa: S603, S607


def _repo(path: Path) -> Path:
    path.mkdir()
    _git(path, "init", "-q")
    (path / "file.txt").write_text("x")
    _git(path, "add", "file.txt")
    return path


def test_real_repository_tracks_no_symlink() -> None:
    result = _check(ROOT)
    assert result.returncode == 0, result.stderr


def test_script_fails_on_tracked_symlink_and_names_path_and_reason(tmp_path: Path) -> None:
    repo = _repo(tmp_path / "r")
    (repo / "my dir").mkdir()
    (repo / "my dir" / "my link").symlink_to("../file.txt")
    _git(repo, "add", ".")
    result = _check(repo)
    assert result.returncode == 1
    assert "my dir/my link" in result.stderr
    assert "Portainer" in result.stderr


def test_script_passes_without_symlinks_and_ignores_untracked_ones(tmp_path: Path) -> None:
    repo = _repo(tmp_path / "r")
    (repo / "link").symlink_to("file.txt")
    assert _check(repo).returncode == 0


def test_script_fails_when_git_fails(tmp_path: Path) -> None:
    (tmp_path / "plain").mkdir()
    result = _check(tmp_path / "plain")
    assert result.returncode == 2
    assert "could not list tracked files" in result.stderr


def test_ci_changes_job_runs_the_guard_after_checkout_without_a_path_condition() -> None:
    job = _load("ci.yml")["jobs"]["changes"]
    steps = job["steps"]
    guard = [i for i, s in enumerate(steps) if "scripts/check-symlinks.sh" in s.get("run", "")]
    assert len(guard) == 1
    assert "if" not in steps[guard[0]]
    checkout = next(
        i for i, s in enumerate(steps) if s.get("uses", "").startswith("actions/checkout@")
    )
    assert checkout < guard[0]
    # The guard must run in every run that runs any job: the other jobs wait for `changes`.
    for name, other in _load("ci.yml")["jobs"].items():
        if name != "changes":
            assert "changes" in other["needs"], name


def test_ci_scripts_job_runs_the_guard_test() -> None:
    steps = _load("ci.yml")["jobs"]["scripts"]["steps"]
    assert any("bash scripts/check-symlinks.test.sh" in s.get("run", "") for s in steps)


def test_release_guard_job_blocks_publishing() -> None:
    release = _load("release.yml")
    steps = release["jobs"]["symlinks"]["steps"]
    assert any("scripts/check-symlinks.sh" in s.get("run", "") for s in steps)
    assert "if" not in release["jobs"]["symlinks"]
    needs = release["jobs"]["publish"]["needs"]
    assert "symlinks" in needs
    assert "tests" in needs


def test_native_ios_runs_cap_sync_before_any_xcodebuild_step() -> None:
    # cap sync generates the ignored CapApp-SPM/symlinks/capacitor-ios link Package.swift resolves.
    steps = _load("native.yml")["jobs"]["ios"]["steps"]
    runs = [s.get("run", "") for s in steps]
    sync = runs.index("pnpm exec cap sync ios")
    first_xcode = next(i for i, r in enumerate(runs) if "xcodebuild" in r)
    assert sync < first_xcode


@pytest.mark.parametrize("pattern", ["App/CapApp-SPM/symlinks"])
def test_ios_gitignore_ignores_the_generated_link(pattern: str) -> None:
    lines = (ROOT / "frontend" / "ios" / ".gitignore").read_text().splitlines()
    assert pattern in lines
