"""Random comparison of the backend and the frontend opening-hours evaluators over the frontend
subset (dev tool, not part of the test suite): `uv run python scripts/compare_opening_hours.py
[count] [seed]`. Prints every rule whose day_hours differ; exit code 1 when there are any.
Needs node >= 22.6 (runs the frontend .ts file with --experimental-strip-types)."""

import json
import random
import subprocess
import sys
import tempfile
from datetime import date, timedelta
from pathlib import Path

from rumbo.planner.opening_hours import day_hours

ROOT = Path(__file__).resolve().parents[2]
FRONTEND = ROOT / "frontend" / "src" / "shared" / "hours" / "openingHours.ts"
DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]
TIMES = ["00:00", "06:00", "08:30", "10:00", "12:00", "17:00", "18:00", "22:00", "24:00"]
MONDAY = date(2026, 12, 14)


def _selector(rng: random.Random) -> str:
    items = []
    for _ in range(rng.randint(1, 2)):
        if rng.random() < 0.15:
            items.append("PH")
        elif rng.random() < 0.5:
            items.append(rng.choice(DAYS))
        else:
            items.append(f"{rng.choice(DAYS)}-{rng.choice(DAYS)}")
    return ",".join(items)


def _times(rng: random.Random) -> str:
    out = []
    for _ in range(rng.randint(1, 2)):
        a = rng.choice(TIMES[:-1])
        b = rng.choice([t for t in TIMES + ["02:00", "03:00"] if t != a])
        out.append(f"{a}-{b}")
    return ",".join(out)


def _part(rng: random.Random) -> str:
    kind = rng.random()
    if kind < 0.12:
        return "24/7"
    if kind < 0.2:
        return "off"
    if kind < 0.3:
        return _times(rng)
    if kind < 0.45:
        return f"{_selector(rng)} off"
    return f"{_selector(rng)} {_times(rng)}"


def random_rule(rng: random.Random, size: int = 3) -> str:
    groups = [
        ", ".join(_part(rng) for _ in range(rng.randint(1, size)))
        for _ in range(rng.randint(1, size))
    ]
    return "; ".join(groups)


def main() -> int:
    count = int(sys.argv[1]) if len(sys.argv) > 1 else 1000
    rng = random.Random(int(sys.argv[2]) if len(sys.argv) > 2 else 1)  # noqa: S311
    size = int(sys.argv[3]) if len(sys.argv) > 3 else 3
    rules = [random_rule(rng, size) for _ in range(count)]
    dates = [(MONDAY + timedelta(days=i)).isoformat() for i in range(7)]
    with tempfile.TemporaryDirectory() as tmp:
        runner = Path(tmp) / "run.mjs"
        runner.write_text(
            f"import {{ dayHours }} from {json.dumps(FRONTEND.as_uri())}\n"
            "import { readFileSync } from 'node:fs'\n"
            "const { rules, dates } = JSON.parse(readFileSync(process.argv[2], 'utf8'))\n"
            "console.log(JSON.stringify(rules.map((r) => dates.flatMap((d) =>"
            " [false, true].map((h) => dayHours(r, d, h))))))\n"
        )
        data = Path(tmp) / "rules.json"
        data.write_text(json.dumps({"rules": rules, "dates": dates}))
        result = subprocess.run(  # noqa: S603
            ["node", "--experimental-strip-types", "--no-warnings", str(runner), str(data)],  # noqa: S607
            capture_output=True,
            text=True,
        )
    if result.returncode:
        sys.exit(result.stderr)
    front = json.loads(result.stdout)
    differences = 0
    for rule, rows in zip(rules, front, strict=True):
        for i, got in enumerate(rows):
            day, holiday = dates[i // 2], i % 2 == 1
            back = day_hours(rule, date.fromisoformat(day), holiday)
            want = {"kind": back.kind, "intervals": [list(x) for x in back.intervals]}
            if got != want and got["kind"] != "unknown":
                differences += 1
                print(f"{rule!r} {day} holiday={holiday}\n  backend  {want}\n  frontend {got}")
                break
    print(f"{differences} of {count} rules differ")
    return 1 if differences else 0


if __name__ == "__main__":
    sys.exit(main())
