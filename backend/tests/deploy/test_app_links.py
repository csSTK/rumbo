import json
import os
import re
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "frontend" / "nginx" / "app-links.sh"
CONF = (ROOT / "frontend" / "nginx" / "default.conf").read_text()
DOCKERFILE = (ROOT / "frontend" / "Dockerfile").read_text()
FP = ":".join(["AB"] * 32)
FP2 = ":".join(["01"] * 32)
APP_ID = "ABCDE12345.app.rumbo"

_APP_ENV = ("RUMBO_IOS_APP_IDS", "RUMBO_ANDROID_PACKAGE", "RUMBO_ANDROID_CERT_SHA256")


def _render(tmp_path: Path, **env: str) -> Path:
    base = {k: v for k, v in os.environ.items() if k not in _APP_ENV}
    base["RUMBO_APP_LINKS_DIR"] = str(tmp_path)
    base.update(env)
    subprocess.run(["sh", str(SCRIPT)], env=base, check=True, capture_output=True)  # noqa: S603, S607
    return tmp_path / ".well-known"


def _location(path: str) -> str:
    m = re.search(r"location = " + re.escape(path) + r" \{(.*?)\n    \}", CONF, re.DOTALL)
    assert m, path
    return m.group(1)


def test_renders_apple_association_for_login_confirm_only(tmp_path: Path) -> None:
    other = "ZYXWV98765.app.rumbo.beta"
    wk = _render(tmp_path, RUMBO_IOS_APP_IDS=f"{APP_ID}, {other}")
    data = json.loads((wk / "apple-app-site-association").read_text())
    (detail,) = data["applinks"]["details"]
    assert detail["appIDs"] == [APP_ID, other]
    assert detail["components"] == [{"/": "/login/confirm*"}]
    assert not (wk / "assetlinks.json").exists()


def test_renders_assetlinks_with_package_and_fingerprints(tmp_path: Path) -> None:
    wk = _render(
        tmp_path, RUMBO_ANDROID_PACKAGE="app.rumbo", RUMBO_ANDROID_CERT_SHA256=f"{FP},{FP2}"
    )
    (entry,) = json.loads((wk / "assetlinks.json").read_text())
    assert entry["relation"] == ["delegate_permission/common.handle_all_urls"]
    assert entry["target"] == {
        "namespace": "android_app",
        "package_name": "app.rumbo",
        "sha256_cert_fingerprints": [FP, FP2],
    }
    assert not (wk / "apple-app-site-association").exists()


def test_renders_nothing_without_env(tmp_path: Path) -> None:
    wk = _render(tmp_path)
    assert list(wk.iterdir()) == []


def test_android_needs_package_and_fingerprints(tmp_path: Path) -> None:
    assert not (_render(tmp_path, RUMBO_ANDROID_PACKAGE="app.rumbo") / "assetlinks.json").exists()
    assert not (_render(tmp_path, RUMBO_ANDROID_CERT_SHA256=FP) / "assetlinks.json").exists()


def test_stale_files_are_removed_when_env_is_cleared(tmp_path: Path) -> None:
    _render(tmp_path, RUMBO_IOS_APP_IDS=APP_ID)
    assert list(_render(tmp_path).iterdir()) == []


@pytest.mark.parametrize(
    "env",
    [
        {"RUMBO_IOS_APP_IDS": 'ABCDE12345.app"],"x":["'},
        {"RUMBO_IOS_APP_IDS": "not-an-app-id"},
        {"RUMBO_ANDROID_PACKAGE": 'app"x', "RUMBO_ANDROID_CERT_SHA256": FP},
        {"RUMBO_ANDROID_PACKAGE": 'app.rumbo\n"x', "RUMBO_ANDROID_CERT_SHA256": FP},
        {"RUMBO_IOS_APP_IDS": 'ABCDE12345.app\n"x'},
        {"RUMBO_ANDROID_PACKAGE": "app.rumbo", "RUMBO_ANDROID_CERT_SHA256": FP + '\n"x'},
        {"RUMBO_ANDROID_PACKAGE": "app.rumbo", "RUMBO_ANDROID_CERT_SHA256": 'AB"'},
    ],
)
def test_invalid_values_are_never_written(tmp_path: Path, env: dict[str, str]) -> None:
    assert list(_render(tmp_path, **env).iterdir()) == []


def test_apple_location_is_exact_json_and_404_without_file() -> None:
    block = _location("/.well-known/apple-app-site-association")
    assert "default_type application/json" in block
    assert "try_files $uri =404" in block
    assert "index.html" not in block
    assert "return 30" not in block and "rewrite" not in block
    assert "rumbo-security-headers.conf" in block
    assert "max-age=300" in block


def test_assetlinks_location_is_exact_json_and_404_without_file() -> None:
    block = _location("/.well-known/assetlinks.json")
    assert "default_type application/json" in block
    assert "try_files $uri =404" in block
    assert "index.html" not in block
    assert "return 30" not in block and "rewrite" not in block
    assert "rumbo-security-headers.conf" in block


def test_locations_read_the_directory_the_script_writes() -> None:
    script = SCRIPT.read_text()
    assert "/tmp/rumbo-app-links" in script  # noqa: S108
    for path in ("/.well-known/apple-app-site-association", "/.well-known/assetlinks.json"):
        assert "root /tmp/rumbo-app-links;" in _location(path)  # noqa: S108


def test_well_known_locations_come_before_the_spa_fallback() -> None:
    fallback = CONF.index("    location / {")
    assert CONF.index("location = /.well-known/apple-app-site-association") < fallback
    assert CONF.index("location = /.well-known/assetlinks.json") < fallback


def test_dockerfile_installs_the_script_as_an_executable_entrypoint_hook() -> None:
    assert re.search(
        r"COPY --chmod=755 nginx/app-links\.sh /docker-entrypoint\.d/\d+-[\w-]+\.sh", DOCKERFILE
    )
    # the image stays non-root: no later USER root after the final USER 101
    assert DOCKERFILE.rindex("USER 101") > DOCKERFILE.rindex("USER root")
