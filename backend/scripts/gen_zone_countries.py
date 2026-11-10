"""Regenerate src/rumbo/integrations/zone_countries.py from the system IANA zone.tab.

Usage (from backend/): uv run python scripts/gen_zone_countries.py [path/to/zone.tab]
"""

import sys
from pathlib import Path

from tzfpy import timezonenames

ZONE_TAB = Path(sys.argv[1] if len(sys.argv) > 1 else "/usr/share/zoneinfo/zone.tab")
OUT = Path(__file__).resolve().parents[1] / "src/rumbo/integrations/zone_countries.py"
HEADER = '''"""Time zone name -> ISO 3166-1 alpha-2 country.

Generated data, do not edit by hand: `python backend/scripts/gen_zone_countries.py`, from the
IANA zone.tab of tzdata {version} (zone names restricted to those tzfpy returns). Zones outside
zone.tab (Etc/*) have no country. Limits: one country per zone (Kosovo shares Europe/Belgrade
with Serbia; `country.py` overrides that with a bounding box).
"""

ZONE_COUNTRY: dict[str, str] = {{
'''

zones = set(timezonenames())
mapping: dict[str, str] = {}
for line in ZONE_TAB.read_text().splitlines():
    if line and not line.startswith("#"):
        code, _, zone = line.split("\t")[:3]
        mapping[zone] = code
version_file = ZONE_TAB.parent / "+VERSION"
version = version_file.read_text().strip() if version_file.exists() else "unknown"
rows = "".join(f'    "{z}": "{mapping[z]}",\n' for z in sorted(mapping) if z in zones)
OUT.write_text(HEADER.format(version=version) + rows + "}\n")
