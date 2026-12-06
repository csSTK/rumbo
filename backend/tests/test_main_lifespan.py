import logging
from collections.abc import Iterator

import pytest

from rumbo.config import get_settings
from rumbo.main import create_app

MISSING_KEY_MESSAGE = "RUMBO_SECRET_KEY is not set"


@pytest.fixture(autouse=True)
def fresh_settings_cache() -> Iterator[None]:
    # Every test in this module starts and ends without a cached Settings, even when an
    # assertion fails, so a key set here never reaches later tests.
    get_settings.cache_clear()
    try:
        yield
    finally:
        get_settings.cache_clear()


@pytest.fixture
def empty_secret_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "")


async def test_lifespan_logs_error_when_secret_key_is_empty(
    empty_secret_key: None, caplog: pytest.LogCaptureFixture
) -> None:
    app = create_app()
    with caplog.at_level(logging.INFO):
        async with app.router.lifespan_context(app):
            pass
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert len(errors) == 1
    assert MISSING_KEY_MESSAGE in errors[0].getMessage()


async def test_lifespan_still_starts_without_secret_key(
    empty_secret_key: None, caplog: pytest.LogCaptureFixture
) -> None:
    app = create_app()
    entered = False
    async with app.router.lifespan_context(app):
        entered = True
    assert entered
    assert any(MISSING_KEY_MESSAGE in r.getMessage() for r in caplog.records)


async def test_lifespan_is_silent_when_secret_key_is_set(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "a-test-key-value-that-is-long-enough-for-startup")
    get_settings.cache_clear()
    app = create_app()
    with caplog.at_level(logging.INFO):
        async with app.router.lifespan_context(app):
            pass
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


async def test_lifespan_starts_with_a_short_secret_key_and_warns(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "too-short")
    get_settings.cache_clear()
    app = create_app()
    entered = False
    with caplog.at_level(logging.INFO):
        async with app.router.lifespan_context(app):
            entered = True
    assert entered
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any("openssl rand -base64 32" in w for w in warnings)
    assert not any("too-short" in w for w in warnings)


async def test_lifespan_starts_with_insecure_cookies_on_https_and_warns(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "k" * 32)
    monkeypatch.setenv("PUBLIC_APP_URL", "https://rumbo.example.org")
    monkeypatch.setenv("RUMBO_COOKIE_SECURE", "false")
    get_settings.cache_clear()
    app = create_app()
    entered = False
    with caplog.at_level(logging.INFO):
        async with app.router.lifespan_context(app):
            entered = True
    assert entered
    assert any(
        "RUMBO_COOKIE_SECURE=true" in r.getMessage()
        for r in caplog.records
        if r.levelno == logging.WARNING
    )


async def test_lifespan_starts_with_dev_login_on_a_public_host_and_warns(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "k" * 32)
    monkeypatch.setenv("PUBLIC_APP_URL", "http://rumbo.example.org")
    monkeypatch.setenv("RUMBO_COOKIE_SECURE", "false")
    monkeypatch.setenv("RUMBO_DEV_LOGIN", "true")
    get_settings.cache_clear()
    app = create_app()
    entered = False
    with caplog.at_level(logging.INFO):
        async with app.router.lifespan_context(app):
            entered = True
    assert entered
    assert any(
        "RUMBO_DEV_LOGIN" in r.getMessage() for r in caplog.records if r.levelno == logging.WARNING
    )
