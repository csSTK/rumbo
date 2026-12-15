import re
from pathlib import Path

import pytest

from rumbo.config import Settings

COMPOSE = Path(__file__).resolve().parents[3] / "docker-compose.prod.yml"


def _backend_env_block() -> str:
    text = COMPOSE.read_text()
    start = text.index("environment: &backend-env")
    end = text.index("\n  extra_hosts:", start)
    return text[start:end]


def _aliases() -> set[str]:
    return {str(f.validation_alias) for f in Settings.model_fields.values() if f.validation_alias}


def test_every_setting_is_passed_through_the_backend_environment() -> None:
    block = _backend_env_block()
    declared = set(re.findall(r"^\s{4}([A-Z][A-Z0-9_]*):", block, re.MULTILINE))
    missing = sorted(_aliases() - declared)
    assert not missing, f"add to x-backend environment of docker-compose.prod.yml: {missing}"


def test_optional_settings_interpolate_with_empty_default() -> None:
    block = _backend_env_block()
    for name in _aliases() - {"RUMBO_SECRET_KEY", "RUMBO_STORAGE_DIR", "RUMBO_TRUSTED_PROXIES"}:
        assert f"{name}: ${{{name}:-}}" in block, name


def test_empty_env_values_fall_back_to_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in _aliases():
        monkeypatch.setenv(name, "")
    settings = Settings(_env_file=None)  # type: ignore[call-arg]
    assert settings.imap_port == 993
    assert settings.overpass_timeout == 30
    assert settings.cookie_secure is True
    assert settings.dev_login is False
    assert settings.db_host == "localhost"
    assert settings.database_url == ""
    assert settings.photon_url is None
    assert settings.transit_contact is None
    assert settings.smtp_user is None
    assert settings.secret_key is None
    assert settings.db_sslmode == ""


def test_web_service_passes_the_app_link_variables_through() -> None:
    text = COMPOSE.read_text()
    web = text[text.index("\n  web:") : text.index("\nnetworks:")]
    for name in ("RUMBO_IOS_APP_IDS", "RUMBO_ANDROID_PACKAGE", "RUMBO_ANDROID_CERT_SHA256"):
        assert f"{name}: ${{{name}:-}}" in web, name
