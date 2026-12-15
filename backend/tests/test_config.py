# ruff: noqa: S106
import logging
from pathlib import Path

import pytest
from pydantic import SecretStr, ValidationError

from rumbo.config import Settings


def test_settings_read_env_vars(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/db")
    monkeypatch.setenv("RUMBO_SECRET_KEY", "s3cret")
    settings = Settings()
    assert settings.database_url == "postgresql+asyncpg://u:p@h/db"
    assert settings.secret_key.get_secret_value() == "s3cret"


def test_default_env_file_is_repo_root_env_independent_of_cwd() -> None:
    from rumbo.config import REPO_ROOT_ENV_FILE
    from tests.conftest import SETTINGS_ENV_FILES

    env_files = SETTINGS_ENV_FILES
    assert REPO_ROOT_ENV_FILE in env_files
    assert REPO_ROOT_ENV_FILE.is_absolute()
    # the repo root is the directory holding backend/ and CLAUDE.md
    assert (REPO_ROOT_ENV_FILE.parent / "backend" / "pyproject.toml").is_file()


def test_settings_load_from_env_file_regardless_of_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for var in ("DATABASE_URL", "RUMBO_SECRET_KEY"):
        monkeypatch.delenv(var, raising=False)
    env_file = tmp_path / "root" / ".env"
    env_file.parent.mkdir()
    env_file.write_text("DATABASE_URL=postgresql+asyncpg://a:b@c/d\nRUMBO_SECRET_KEY=fromfile\n")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    settings = Settings(_env_file=env_file)  # type: ignore[call-arg]
    assert settings.database_url == "postgresql+asyncpg://a:b@c/d"
    assert settings.secret_key.get_secret_value() == "fromfile"


def test_smtp_settings_defaults_and_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/db")
    monkeypatch.setenv("RUMBO_SECRET_KEY", "s")
    for var in ("SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "SMTP_TLS"):
        monkeypatch.delenv(var, raising=False)
    s = Settings(_env_file=None)  # type: ignore[call-arg]
    assert s.smtp_host == "localhost"
    assert s.smtp_port == 1025
    assert s.smtp_tls == "none"
    assert s.smtp_user is None
    assert s.smtp_password is None

    monkeypatch.setenv("SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("SMTP_PORT", "587")
    monkeypatch.setenv("SMTP_USER", "u")
    monkeypatch.setenv("SMTP_PASSWORD", "pw")
    monkeypatch.setenv("SMTP_FROM", "Rumbo <no-reply@example.com>")
    monkeypatch.setenv("SMTP_TLS", "starttls")
    s = Settings(_env_file=None)  # type: ignore[call-arg]
    assert (s.smtp_host, s.smtp_port, s.smtp_tls) == ("smtp.example.com", 587, "starttls")
    assert s.smtp_password is not None and s.smtp_password.get_secret_value() == "pw"
    assert "pw" not in repr(s)
    assert s.smtp_from == "Rumbo <no-reply@example.com>"


def test_smtp_tls_rejects_unknown_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/db")
    monkeypatch.setenv("RUMBO_SECRET_KEY", "s")
    monkeypatch.setenv("SMTP_TLS", "bogus")
    with pytest.raises(ValueError):
        Settings(_env_file=None)  # type: ignore[call-arg]


def test_ai_allow_private_urls_defaults_false_and_reads_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/db")
    monkeypatch.setenv("RUMBO_SECRET_KEY", "s3cret")
    monkeypatch.delenv("RUMBO_AI_ALLOW_PRIVATE_URLS", raising=False)
    assert Settings(_env_file=None).ai_allow_private_urls is False
    monkeypatch.setenv("RUMBO_AI_ALLOW_PRIVATE_URLS", "true")
    assert Settings(_env_file=None).ai_allow_private_urls is True


def _settings(monkeypatch: pytest.MonkeyPatch, **env: str) -> Settings:
    for key in ("DATABASE_URL", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("RUMBO_SECRET_KEY", "k")
    return Settings(_env_file=None)  # type: ignore[call-arg]


def test_database_url_derived_from_db_parts(monkeypatch: pytest.MonkeyPatch) -> None:
    s = _settings(
        monkeypatch,
        DB_HOST="db",
        DB_PORT="5433",
        DB_USER="u",
        DB_PASSWORD="p",
        DB_NAME="n",
    )
    assert s.database_url == "postgresql+asyncpg://u:p@db:5433/n"


def test_database_url_has_no_default_password(monkeypatch: pytest.MonkeyPatch) -> None:
    s = _settings(monkeypatch)
    assert s.database_url == ""
    with pytest.raises(RuntimeError, match="DATABASE_URL or DB_PASSWORD"):
        s.require_database_url()


def test_database_url_defaults_apply_once_password_is_set(monkeypatch: pytest.MonkeyPatch) -> None:
    s = _settings(monkeypatch, DB_PASSWORD="rumbo")
    assert s.require_database_url() == "postgresql+asyncpg://rumbo:rumbo@localhost:5432/rumbo"


def test_database_url_override_wins(monkeypatch: pytest.MonkeyPatch) -> None:
    s = _settings(monkeypatch, DATABASE_URL="postgresql+asyncpg://a:b@h/x", DB_HOST="db")
    assert s.database_url == "postgresql+asyncpg://a:b@h/x"


def test_database_url_empty_counts_as_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    s = _settings(monkeypatch, DATABASE_URL="", DB_HOST="db", DB_PASSWORD="rumbo")
    assert s.database_url == "postgresql+asyncpg://rumbo:rumbo@db:5432/rumbo"


def test_database_url_escapes_credentials(monkeypatch: pytest.MonkeyPatch) -> None:
    s = _settings(monkeypatch, DB_USER="us@r", DB_PASSWORD="p:a/s s@")
    assert s.database_url == "postgresql+asyncpg://us%40r:p%3Aa%2Fs%20s%40@localhost:5432/rumbo"


def test_dev_login_defaults_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("RUMBO_DEV_LOGIN", raising=False)
    settings = Settings(  # type: ignore[call-arg]
        _env_file=None, database_url="postgresql+asyncpg://u:p@h/db", secret_key="s"
    )
    assert settings.dev_login is False


def test_dev_login_default_ignores_a_local_env_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text("RUMBO_DEV_LOGIN=true\nRUMBO_COOKIE_SECURE=false\n")
    monkeypatch.delenv("RUMBO_DEV_LOGIN", raising=False)
    monkeypatch.delenv("RUMBO_COOKIE_SECURE", raising=False)
    assert Settings(_env_file=env_file).dev_login is True  # type: ignore[call-arg]
    isolated = Settings(_env_file=None, database_url="postgresql+asyncpg://u:p@h/db")  # type: ignore[call-arg]
    assert isolated.dev_login is False


def test_dev_login_with_secure_cookies_is_rejected() -> None:
    with pytest.raises(ValueError, match="RUMBO_DEV_LOGIN"):
        Settings(
            database_url="postgresql+asyncpg://u:p@h/db",
            secret_key="s",  # type: ignore[arg-type]
            dev_login=True,
            cookie_secure=True,
        )


def test_dev_login_allowed_with_insecure_cookies() -> None:
    settings = Settings(
        database_url="postgresql+asyncpg://u:p@h/db",
        secret_key="s",  # type: ignore[arg-type]
        dev_login=True,
        cookie_secure=False,
    )
    assert settings.dev_login is True


def _only_database_url(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr("rumbo.config.REPO_ROOT_ENV_FILE", tmp_path / "none.env")
    monkeypatch.setitem(Settings.model_config, "env_file", (tmp_path / "none.env",))
    monkeypatch.delenv("RUMBO_SECRET_KEY", raising=False)
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/db")


def test_settings_load_without_secret_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _only_database_url(monkeypatch, tmp_path)
    settings = Settings()
    assert settings.database_url == "postgresql+asyncpg://u:p@h/db"
    assert settings.secret_key is None


def test_require_secret_key_fails_fast_when_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _only_database_url(monkeypatch, tmp_path)
    with pytest.raises(RuntimeError, match="RUMBO_SECRET_KEY"):
        Settings().require_secret_key()


def test_csrf_and_cipher_fail_fast_without_secret_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from rumbo.common import crypto
    from rumbo.common.auth import csrf_token_for

    _only_database_url(monkeypatch, tmp_path)
    monkeypatch.setattr("rumbo.config.get_settings", lambda: Settings())
    with pytest.raises(RuntimeError, match="RUMBO_SECRET_KEY"):
        csrf_token_for(Settings(), "token")
    crypto.get_cipher.cache_clear()
    with pytest.raises(RuntimeError, match="RUMBO_SECRET_KEY"):
        crypto.get_cipher()
    crypto.get_cipher.cache_clear()


def test_require_secret_key_rejects_empty_value(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _only_database_url(monkeypatch, tmp_path)
    monkeypatch.setenv("RUMBO_SECRET_KEY", "")
    with pytest.raises(RuntimeError, match="RUMBO_SECRET_KEY"):
        Settings().require_secret_key()


def test_require_secret_key_returns_set_key_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _only_database_url(monkeypatch, tmp_path)
    monkeypatch.setenv("RUMBO_SECRET_KEY", "s3cret")
    assert Settings().require_secret_key() == "s3cret"


def test_vapid_settings_default_to_unset_and_hide_private_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for var in ("RUMBO_VAPID_PUBLIC_KEY", "RUMBO_VAPID_PRIVATE_KEY", "RUMBO_VAPID_SUBJECT"):
        monkeypatch.delenv(var, raising=False)
    settings = Settings(_env_file=None)  # type: ignore[call-arg]
    assert settings.vapid_public_key is None
    assert settings.vapid_private_key is None
    monkeypatch.setenv("RUMBO_VAPID_PRIVATE_KEY", "zq9-secret")
    monkeypatch.setenv("RUMBO_VAPID_PUBLIC_KEY", "pub")
    monkeypatch.setenv("RUMBO_VAPID_SUBJECT", "mailto:a@b.c")
    settings = Settings(_env_file=None)  # type: ignore[call-arg]
    assert settings.vapid_public_key == "pub"
    assert settings.vapid_subject == "mailto:a@b.c"
    assert settings.vapid_private_key.get_secret_value() == "zq9-secret"
    assert "zq9-secret" not in repr(settings)


def test_transport_keys_default_off_and_read_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in ("RUMBO_DB_CLIENT_ID", "RUMBO_DB_API_KEY", "RUMBO_SWISS_API_KEY"):
        monkeypatch.delenv(var, raising=False)
    off = Settings(_env_file=None)  # type: ignore[call-arg]
    assert off.db_client_id is None
    assert off.db_api_key is None
    assert off.swiss_api_key is None

    monkeypatch.setenv("RUMBO_DB_CLIENT_ID", "cid")
    monkeypatch.setenv("RUMBO_DB_API_KEY", "dbkey")
    monkeypatch.setenv("RUMBO_SWISS_API_KEY", "chkey")
    on = Settings(_env_file=None)  # type: ignore[call-arg]
    assert on.db_client_id == "cid"
    assert on.db_api_key is not None and on.db_api_key.get_secret_value() == "dbkey"
    assert on.swiss_api_key is not None and on.swiss_api_key.get_secret_value() == "chkey"
    assert "dbkey" not in repr(on) and "chkey" not in repr(on)


def test_photon_url_defaults_off_and_empty_counts_as_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PHOTON_URL", raising=False)
    assert Settings(_env_file=None).photon_url is None  # type: ignore[call-arg]
    monkeypatch.setenv("PHOTON_URL", "")
    assert Settings(_env_file=None).photon_url is None  # type: ignore[call-arg]
    assert Settings(_env_file=None).photon_timeout == 5  # type: ignore[call-arg]


def test_photon_url_accepts_http_and_https(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PHOTON_URL", "http://photon:2322/")
    assert Settings(_env_file=None).photon_url == "http://photon:2322"  # type: ignore[call-arg]


@pytest.mark.parametrize("value", ["file:///etc/passwd", "ftp://x.test", "photon:2322", "http://"])
def test_photon_url_with_other_scheme_is_refused(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("PHOTON_URL", value)
    with pytest.raises(ValueError, match="PHOTON_URL"):
        Settings(_env_file=None)  # type: ignore[call-arg]


def test_db_sslmode_unset_means_no_connect_args(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DB_SSLMODE", raising=False)
    monkeypatch.delenv("DB_SSLROOTCERT", raising=False)
    assert _settings(monkeypatch).db_connect_args == {}


@pytest.mark.parametrize(
    "mode", ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]
)
def test_db_sslmode_is_passed_to_asyncpg(monkeypatch: pytest.MonkeyPatch, mode: str) -> None:
    monkeypatch.delenv("DB_SSLROOTCERT", raising=False)
    assert _settings(monkeypatch, DB_SSLMODE=mode).db_connect_args == {"ssl": mode}


def test_db_sslmode_rejects_unknown_value(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(ValueError):
        _settings(monkeypatch, DB_SSLMODE="sometimes")


def test_db_sslmode_empty_counts_as_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _settings(monkeypatch, DB_SSLMODE="").db_connect_args == {}


def test_db_sslrootcert_builds_verifying_context(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import datetime as dt
    import ssl

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "ca")])
    now = dt.datetime.now(dt.UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(1)
        .not_valid_before(now)
        .not_valid_after(now + dt.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    ca = tmp_path / "ca.pem"
    ca.write_bytes(cert.public_bytes(serialization.Encoding.PEM))

    full = _settings(monkeypatch, DB_SSLMODE="verify-full", DB_SSLROOTCERT=str(ca)).db_connect_args
    assert isinstance(full["ssl"], ssl.SSLContext)
    assert full["ssl"].verify_mode == ssl.CERT_REQUIRED and full["ssl"].check_hostname is True

    ca_only = _settings(monkeypatch, DB_SSLMODE="verify-ca", DB_SSLROOTCERT=str(ca)).db_connect_args
    assert (
        ca_only["ssl"].verify_mode == ssl.CERT_REQUIRED and ca_only["ssl"].check_hostname is False
    )


def test_db_sslrootcert_requires_a_verifying_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(ValueError):
        _settings(monkeypatch, DB_SSLMODE="require", DB_SSLROOTCERT="/x.pem")


def test_ors_url_defaults_to_heigit_and_strips_trailing_slash(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ORS_URL", raising=False)
    assert Settings(_env_file=None).ors_url == "https://api.heigit.org/openrouteservice"  # type: ignore[call-arg]
    monkeypatch.setenv("ORS_URL", "")
    assert Settings(_env_file=None).ors_url == "https://api.heigit.org/openrouteservice"  # type: ignore[call-arg]
    monkeypatch.setenv("ORS_URL", "http://ors:8082/ors/")
    assert Settings(_env_file=None).ors_url == "http://ors:8082/ors"  # type: ignore[call-arg]


@pytest.mark.parametrize(
    "value",
    [
        "ftp://x",
        "not a url",
        "https://u:p@host",
        "https://h/ors?x=1",
        "https://h/ors#frag",
        "https://",
    ],
)
def test_ors_url_with_invalid_value_is_refused(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("ORS_URL", value)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)  # type: ignore[call-arg]


# --- startup hardening (rumbo-d9v.5) ---------------------------------------------------------

_DB = "postgresql+asyncpg://u:p@h/db"


def _startup_warnings(settings: Settings, caplog: pytest.LogCaptureFixture) -> list[str]:
    from rumbo.config import check_startup

    caplog.clear()
    with caplog.at_level(logging.INFO):
        check_startup(settings)  # must never raise
    return [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]


def test_insecure_cookies_with_an_https_app_url_load_and_warn_at_startup(
    caplog: pytest.LogCaptureFixture,
) -> None:
    s = Settings(database_url=_DB, public_app_url="https://rumbo.example.org", cookie_secure=False)
    assert s.cookie_secure is False
    warnings = _startup_warnings(s, caplog)
    assert len(warnings) == 1
    assert "RUMBO_COOKIE_SECURE=true" in warnings[0]


def test_insecure_cookies_are_fine_for_a_plain_http_app_url(
    caplog: pytest.LogCaptureFixture,
) -> None:
    s = Settings(database_url=_DB, public_app_url="http://localhost:5173", cookie_secure=False)
    assert s.cookie_secure is False
    assert _startup_warnings(s, caplog) == []


def test_https_app_url_check_is_case_insensitive(caplog: pytest.LogCaptureFixture) -> None:
    s = Settings(database_url=_DB, public_app_url="HTTPS://Rumbo.example.org", cookie_secure=False)
    assert any("RUMBO_COOKIE_SECURE" in w for w in _startup_warnings(s, caplog))


@pytest.mark.parametrize(
    "url", ["http://localhost:5173", "http://127.0.0.1:8000", "http://localhost"]
)
def test_dev_login_is_allowed_on_localhost_without_warning(
    url: str, caplog: pytest.LogCaptureFixture
) -> None:
    s = Settings(database_url=_DB, public_app_url=url, cookie_secure=False, dev_login=True)
    assert _startup_warnings(s, caplog) == []


@pytest.mark.parametrize(
    "url", ["http://rumbo.example.org", "http://192.168.1.5:5173", "http://localhost.evil.test"]
)
def test_dev_login_on_other_hosts_loads_and_warns_at_startup(
    url: str, caplog: pytest.LogCaptureFixture
) -> None:
    s = Settings(database_url=_DB, public_app_url=url, cookie_secure=False, dev_login=True)
    assert s.dev_login is True
    warnings = _startup_warnings(s, caplog)
    assert len(warnings) == 1
    assert "RUMBO_DEV_LOGIN" in warnings[0]


def test_short_secret_key_warns_at_startup_with_a_generation_hint(
    caplog: pytest.LogCaptureFixture,
) -> None:
    short = Settings(database_url=_DB, secret_key="x" * 31)  # type: ignore[arg-type]
    warnings = _startup_warnings(short, caplog)
    assert len(warnings) == 1
    assert "at least 32 characters" in warnings[0]
    assert "openssl rand -base64 32" in warnings[0]
    assert "x" * 31 not in warnings[0]  # the key itself is never logged
    assert (
        _startup_warnings(
            Settings(database_url=_DB, secret_key="x" * 32),  # type: ignore[arg-type]
            caplog,
        )
        == []
    )


def test_missing_secret_key_is_not_a_startup_warning(caplog: pytest.LogCaptureFixture) -> None:
    # logged as an error by log_missing_secret_key instead
    assert _startup_warnings(Settings(database_url=_DB), caplog) == []


def test_api_docs_default_off() -> None:
    assert Settings(database_url=_DB).api_docs is False


def test_api_docs_hidden_unless_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from rumbo.config import get_settings
    from rumbo.main import create_app

    monkeypatch.delenv("RUMBO_API_DOCS", raising=False)
    get_settings.cache_clear()
    off = TestClient(create_app())
    assert [off.get(p).status_code for p in ("/api/docs", "/api/openapi.json")] == [404, 404]
    monkeypatch.setenv("RUMBO_API_DOCS", "true")
    get_settings.cache_clear()
    on = TestClient(create_app())
    assert [on.get(p).status_code for p in ("/api/docs", "/api/openapi.json")] == [200, 200]
    get_settings.cache_clear()


@pytest.mark.parametrize(
    "contact",
    [
        "https://user:pass@example.com/contact",
        "https://user@example.com/contact",
        "http://user:pass@example.com",
    ],
)
def test_transit_contact_rejects_userinfo(monkeypatch: pytest.MonkeyPatch, contact: str) -> None:
    with pytest.raises(ValidationError, match="TRANSIT_CONTACT must not contain a username"):
        _settings(monkeypatch, TRANSIT_CONTACT=contact)


def test_transit_contact_userinfo_error_does_not_echo_the_password(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(ValidationError) as exc:
        _settings(monkeypatch, TRANSIT_CONTACT="https://ops:hunter2@example.com/contact")
    assert "hunter2" not in str(exc.value)
    assert "ops:" not in str(exc.value)


def test_transit_contact_rejects_value_over_200_characters(monkeypatch: pytest.MonkeyPatch) -> None:
    prefix = "https://example.com/"
    too_long = prefix + "a" * (201 - len(prefix))
    with pytest.raises(ValidationError, match="at most 200 characters"):
        _settings(monkeypatch, TRANSIT_CONTACT=too_long)


def test_transit_contact_rejects_email_over_200_characters(monkeypatch: pytest.MonkeyPatch) -> None:
    too_long = "a" * 190 + "@example.com"
    assert len(too_long) > 200
    with pytest.raises(ValidationError, match="at most 200 characters"):
        _settings(monkeypatch, TRANSIT_CONTACT=too_long)


def test_transit_contact_accepts_exactly_200_characters(monkeypatch: pytest.MonkeyPatch) -> None:
    prefix = "https://example.com/"
    at_limit = prefix + "a" * (200 - len(prefix))
    assert len(at_limit) == 200
    assert _settings(monkeypatch, TRANSIT_CONTACT=at_limit).transit_contact == at_limit


@pytest.mark.parametrize(
    "contact",
    [
        "https://example.com/contact",
        "https://example.com/?user=a@b.example",
        "https://example.com/a@b",
        "ops@example.com",
    ],
)
def test_transit_contact_accepts_plain_url_email_and_at_outside_userinfo(
    monkeypatch: pytest.MonkeyPatch, contact: str
) -> None:
    assert _settings(monkeypatch, TRANSIT_CONTACT=contact).transit_contact == contact


def test_transit_contact_unset_stays_none(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TRANSIT_CONTACT", raising=False)
    assert _settings(monkeypatch).transit_contact is None


def _google_env(monkeypatch: pytest.MonkeyPatch, **overrides: str | None) -> Settings:
    values: dict[str, str | None] = {
        "GOOGLE_CALENDAR_CLIENT_ID": "id",
        "GOOGLE_CALENDAR_CLIENT_SECRET": "shh",
        "CALENDAR_OAUTH_REDIRECT_URL": "https://app.test/cb",
        **overrides,
    }
    for name, value in values.items():
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)
    return Settings()


def test_google_calendar_is_enabled_with_all_three_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert _google_env(monkeypatch).google_calendar_enabled is True


@pytest.mark.parametrize(
    "missing",
    ["GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET", "CALENDAR_OAUTH_REDIRECT_URL"],
)
def test_google_calendar_is_disabled_when_a_setting_is_missing_or_empty(
    monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    assert _google_env(monkeypatch, **{missing: None}).google_calendar_enabled is False
    assert _google_env(monkeypatch, **{missing: ""}).google_calendar_enabled is False


def test_google_calendar_secret_is_a_secret_str_and_not_in_repr(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = _google_env(monkeypatch)
    assert isinstance(settings.google_calendar_client_secret, SecretStr)
    assert "shh" not in repr(settings) and "shh" not in str(settings)


def test_calendar_sync_account_rate_limit_default_and_validation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("CALENDAR_SYNC_ACCOUNT_RATE_LIMIT", raising=False)
    assert Settings().calendar_sync_account_rate_limit == 30
    monkeypatch.setenv("CALENDAR_SYNC_ACCOUNT_RATE_LIMIT", "0")
    with pytest.raises(ValidationError):
        Settings()
