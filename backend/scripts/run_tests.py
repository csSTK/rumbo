"""Run the backend tests that the current branch changes could affect (local pipeline).

Pytest runs with `-n auto` (pytest-xdist); `-- -n 0` runs serially.

Usage (from backend/):
  uv run python scripts/run_tests.py [--direct | --all] [--base REF] [-- PYTEST_ARGS]
Changed files are `git diff --name-only BASE...HEAD` plus uncommitted and untracked files. Default
(gate): the affected closure of scripts/affected_tests.py, as in CI. --direct (focused): only the
`tests/<pkg>` of directly changed packages. --all: the full suite. FULL triggers and a failed git
diff run the full suite. The selection goes to stderr; the exit code is pytest's.
"""

import argparse
import importlib.util
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any

BACKEND = Path(__file__).resolve().parents[1]
DEFAULT_BASE = "origin/dev"
Runner = Callable[..., Any]


def _load_affected() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "affected_tests", Path(__file__).resolve().parent / "affected_tests.py"
    )
    if spec is None or spec.loader is None:
        raise ImportError("cannot load affected_tests.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["affected_tests"] = mod
    spec.loader.exec_module(mod)
    return mod


affected_tests = _load_affected()


def changed_files(base: str, root: Path, run: Runner = subprocess.run) -> list[str] | None:
    """Repo-relative changed paths (branch diff, uncommitted, untracked); None if git diff fails."""
    diff = run(
        ["git", "-C", str(root), "diff", "--name-only", "--no-renames", f"{base}...HEAD"],
        capture_output=True,
        text=True,
    )
    if diff.returncode != 0:
        return None
    paths = [p for p in diff.stdout.splitlines() if p.strip()]
    status = run(
        ["git", "-C", str(root), "status", "--porcelain", "-z", "-uall"],
        capture_output=True,
        text=True,
    )
    if status.returncode != 0:
        return None
    entries = [e for e in status.stdout.split("\0") if e]
    i = 0
    while i < len(entries):
        entry = entries[i]
        paths.append(entry[3:])
        if entry[0] in "RC" and i + 1 < len(entries):
            paths.append(entries[i + 1])  # a rename/copy is followed by its source path
            i += 1
        i += 1
    return list(dict.fromkeys(paths))


def direct_targets(changed: list[str], backend: Path) -> tuple[str, dict[str, str]]:
    """(`FULL`, {reason}) or ("", {tests/<pkg>: reason}) for directly changed packages only."""
    targets: dict[str, str] = {}
    for raw in changed:
        path = raw.strip().removeprefix("./")
        if not path.startswith("backend/"):
            continue
        reason = affected_tests.full_reason(path)
        if reason:
            return affected_tests.FULL, {reason: "forces the full suite"}
        for prefix in (affected_tests.SRC, affected_tests.TESTS):
            if path.startswith(prefix):
                pkg = path[len(prefix) :].split("/", 1)[0]
                if (backend / "tests" / pkg).is_dir():
                    targets.setdefault(f"tests/{pkg}", f"changed: {path}")
    return "", dict(sorted(targets.items()))


def _has_workers(extra: list[str]) -> bool:
    """True when the pytest args set the xdist worker count themselves (-n 0 runs serially)."""
    return any(a == "-n" or a.startswith(("-n", "--numprocesses")) for a in extra)


def run_pytest(targets: list[str], extra: list[str], run: Runner) -> int:
    cmd = [
        sys.executable,
        "-m",
        "pytest",
        *([] if _has_workers(extra) else ["-n", "auto"]),
        *targets,
        *extra,
    ]
    return int(run(cmd, cwd=BACKEND).returncode)


def main(argv: list[str], run: Runner = subprocess.run, backend: Path = BACKEND) -> int:
    args_in, extra = (
        (argv[: argv.index("--")], argv[argv.index("--") + 1 :]) if "--" in argv else (argv, [])
    )
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--direct", action="store_true", help="only directly changed packages")
    group.add_argument("--all", action="store_true", help="full suite regardless of changes")
    parser.add_argument("--base", default=DEFAULT_BASE, help="git base ref (default origin/dev)")
    args = parser.parse_args(args_in)

    def full(why: str) -> int:
        print(f"full backend suite: {why}", file=sys.stderr)
        return run_pytest([], extra, run)

    if args.all:
        return full("--all")
    changed = changed_files(args.base, backend.parent, run)
    if changed is None:
        return full(f"git diff {args.base}...HEAD failed")
    select = direct_targets if args.direct else affected_tests.affected
    mode, reasons = select(changed, backend)
    if mode == affected_tests.FULL:
        return full(next(iter(reasons)))
    if not reasons:
        print("no backend tests affected", file=sys.stderr)
        return 0
    for target, why in reasons.items():
        print(f"{target}: {why}", file=sys.stderr)
    return run_pytest(list(reasons), extra, run)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
