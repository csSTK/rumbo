import logging

import pytest

from rumbo.config import get_settings
from rumbo.main import create_app

MISSING_KEY_MESSAGE = "RUMBO_SECRET_KEY is not set"


@pytest.fixture
def empty_secret_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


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
    get_settings.cache_clear()


async def test_lifespan_refuses_a_short_secret_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "too-short")
    get_settings.cache_clear()
    app = create_app()
    try:
        with pytest.raises(RuntimeError, match="openssl rand -base64 32"):
            async with app.router.lifespan_context(app):
                pass
    finally:
        get_settings.cache_clear()
