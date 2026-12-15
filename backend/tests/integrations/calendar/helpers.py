# ruff: noqa: S105, S106
from datetime import UTC, datetime, timedelta

from pydantic import SecretStr

from rumbo.integrations.calendar.google import GoogleOAuth, GoogleTokens

NOW = datetime(2026, 7, 1, 12, 0, tzinfo=UTC)
CLIENT_ID = "client-id-123"
CLIENT_SECRET = "client-secret-xyz"
REDIRECT = "https://app.test/api/calendar/google/callback"
ACCESS = "access-token-abc"
REFRESH = "refresh-token-def"


def make_oauth(transport=None, clock=lambda: NOW) -> GoogleOAuth:  # type: ignore[no-untyped-def]
    return GoogleOAuth(
        CLIENT_ID, SecretStr(CLIENT_SECRET), REDIRECT, transport=transport, clock=clock
    )


def make_tokens(expires_in: int = 3600) -> GoogleTokens:
    return GoogleTokens(ACCESS, REFRESH, NOW + timedelta(seconds=expires_in))
