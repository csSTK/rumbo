import logging

import pytest
from httpx import AsyncClient

from rumbo.common.log_redaction import AccessLogRedactor, redact_path


def _access_record(path: str) -> logging.LogRecord:
    # Same shape uvicorn.access emits: (client, method, full_path, http_version, status).
    return logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        __file__,
        1,
        '%s - "%s %s HTTP/%s" %d',
        ("127.0.0.1:1234", "GET", path, "1.1", 200),
        None,
    )


def test_redact_path_shared_api_and_spa() -> None:
    assert redact_path("/api/shared/SECRET123") == "/api/shared/[redacted]"
    assert redact_path("/api/shared/SECRET123/copy") == "/api/shared/[redacted]/copy"
    assert redact_path("/shared/SECRET123") == "/shared/[redacted]"
    assert redact_path("/api/trips/abc") == "/api/trips/abc"


def test_redact_path_magic_link_query_token() -> None:
    out = redact_path("/api/auth/verify?token=SECRET123&x=1")
    assert "SECRET123" not in out
    assert "token=[redacted]" in out
    assert "x=1" in out


def test_filter_removes_token_from_formatted_line() -> None:
    for path in ("/api/shared/SECRET123", "/api/auth/verify?token=SECRET123"):
        record = _access_record(path)
        assert AccessLogRedactor().filter(record) is True
        assert "SECRET123" not in record.getMessage()


async def test_shared_api_sends_no_referrer(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "test-secret")
    for resp in (
        await client.get("/api/shared/doesnotexist"),
        await client.get("/api/health"),
    ):
        assert resp.headers["referrer-policy"] == "no-referrer"
