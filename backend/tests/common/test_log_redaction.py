import logging

import pytest
from httpx import ASGITransport, AsyncClient

from rumbo.common.log_redaction import AccessLogRedactor, redact_path
from rumbo.main import create_app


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


@pytest.mark.parametrize("method", ["GET", "POST"])
def test_filter_removes_join_token_from_access_record(method: str) -> None:
    for path in ("/api/join/SECRET123", "/join/SECRET123", "/p/api/join/SECRET123?x=1"):
        record = logging.LogRecord(
            "uvicorn.access",
            logging.INFO,
            __file__,
            1,
            '%s - "%s %s HTTP/%s" %d',
            ("127.0.0.1:1234", method, path, "1.1", 200),
            None,
        )
        assert AccessLogRedactor().filter(record) is True
        assert "SECRET123" not in record.getMessage()
        assert "[redacted]" in record.getMessage()


def test_redact_path_join_keeps_other_paths() -> None:
    assert redact_path("/api/join/SECRET123") == "/api/join/[redacted]"
    assert redact_path("/api/trips/abc/join") == "/api/trips/abc/join"
    assert redact_path("/api/joined/abc") == "/api/joined/abc"


def test_redact_path_calendar_feed_with_and_without_prefix() -> None:
    assert redact_path("/api/calendar/SECRET123.ics") == "/api/calendar/[redacted]"
    assert redact_path("/x/y/api/calendar/SECRET123.ics") == "/x/y/api/calendar/[redacted]"
    assert redact_path("/calendar/SECRET123.ics") == "/calendar/[redacted]"
    assert redact_path("/api/trips/abc/calendar-feed") == "/api/trips/abc/calendar-feed"
    assert redact_path("/api/calendar/SECRET123") == "/api/calendar/[redacted]"
    assert redact_path("/api/calendar/SECRET123.ics/") == "/api/calendar/[redacted]/"
    assert redact_path("/api/calendar/SECRET123.ICS") == "/api/calendar/[redacted]"
    assert redact_path("/p/api/calendar/SECRET123.ics?x=1") == "/p/api/calendar/[redacted]?x=1"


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


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("/rumbo/api/shared/SECRET123", "/rumbo/api/shared/[redacted]"),
        ("/rumbo/shared/SECRET123", "/rumbo/shared/[redacted]"),
        ("/proxy/prefix/api/shared/SECRET123/copy", "/proxy/prefix/api/shared/[redacted]/copy"),
        ("/a/b/c/shared/SECRET123", "/a/b/c/shared/[redacted]"),
        ("/rumbo/api/trips/abc", "/rumbo/api/trips/abc"),
    ],
)
def test_redact_path_shared_after_any_prefix(path: str, expected: str) -> None:
    assert redact_path(path) == expected


async def test_unhandled_500_sends_referrer_policy() -> None:
    app = create_app()

    @app.get("/boom")
    async def boom() -> None:
        raise RuntimeError("boom")

    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        resp = await c.get("/boom")
    assert resp.status_code == 500
    assert resp.headers["referrer-policy"] == "no-referrer"


def test_filter_removes_oauth_code_and_state_of_the_calendar_callback() -> None:
    path = "/api/me/calendar-account/google/callback?state=STATE123&code=4%2FCODE456&scope=a+b"
    record = _access_record(path)
    assert AccessLogRedactor().filter(record)
    line = record.getMessage()
    assert "STATE123" not in line and "CODE456" not in line
    assert "/api/me/calendar-account/google/callback?[redacted]" in line
    assert redact_path("/p" + path).startswith("/p/api/me/calendar-account/google/callback?[red")
    assert redact_path("/api/me/calendar-account?x=1") == "/api/me/calendar-account?x=1"
