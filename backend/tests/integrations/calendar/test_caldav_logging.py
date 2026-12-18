import json
import subprocess
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[3]

# Other adapters already raise the httpx logger when the app is imported, so the checks run in a
# fresh interpreter: reset both loggers to NOTSET after the imports, reload the adapter and see
# what the adapter module itself sets.
LEVELS = """
import importlib, logging
import {module} as adapter
for name in ("httpx", "httpcore"):
    logging.getLogger(name).setLevel(logging.NOTSET)
importlib.reload(adapter)
for name in ("httpx", "httpcore"):
    assert logging.getLogger(name).level == logging.WARNING, name
"""

SCENARIO = """
import asyncio, importlib, json, logging
import rumbo.integrations.calendar.caldav as caldav
from tests.integrations.calendar.caldav_server import Calendar, Server
from tests.integrations.calendar.test_caldav import CAL_URL, PERSONAL, provider

for name in ("httpx", "httpcore"):
    logging.getLogger(name).setLevel(logging.NOTSET)
importlib.reload(caldav)
records = []

class Collect(logging.Handler):
    def emit(self, record):
        records.append(f"{record.getMessage()} {record.args}")

logging.getLogger().addHandler(Collect())
logging.getLogger().setLevel(logging.DEBUG)

async def main():
    p = provider(Server("nextcloud", [Calendar(PERSONAL, "Personal")]))
    await p.list_calendars()
    await p.list_changes(CAL_URL, None)

asyncio.run(main())
print(json.dumps(records))
"""


def run(code: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603
        [sys.executable, "-c", code], capture_output=True, text=True, cwd=BACKEND
    )


@pytest.mark.parametrize("module", ["caldav", "google"])
def test_adapter_module_sets_httpx_and_httpcore_to_warning(module: str) -> None:
    result = run(LEVELS.format(module=f"rumbo.integrations.calendar.{module}"))
    assert result.returncode == 0, result.stderr


def test_discovery_and_list_changes_log_no_calendar_url() -> None:
    result = run(SCENARIO)
    assert result.returncode == 0, result.stderr
    haystack = " ".join(json.loads(result.stdout.strip().splitlines()[-1]))
    for leak in ("cloud.example.test", "/remote.php", "alice", "HTTP Request"):
        assert leak not in haystack
    assert "caldav PROPFIND" in haystack
