from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Literal

import pytest
from pydantic import SecretStr

from rumbo.calendar_sync.router import get_providers
from rumbo.integrations.calendar.base import CalendarError, CalendarInfo, CalendarProvider
from rumbo.integrations.calendar.fake import FakeCalendarProvider
from rumbo.integrations.calendar.google import SCOPES, GoogleTokens
from tests.bookings.conftest import maker
from tests.trips.conftest import Actor, mailer, make_actor, settings

# Re-exported so pytest finds the trip fixtures (signed-in actors, fake mailer, settings) here.
__all__ = [
    "Actor",
    "FakeGoogleOAuth",
    "FakeProviders",
    "maker",
    "mailer",
    "make_actor",
    "settings",
]


class FakeGoogleOAuth:
    def __init__(self, scope: str = " ".join(SCOPES)) -> None:
        self.scope = scope
        self.exchanged: list[tuple[str, str]] = []
        self.fail = False

    def authorization_url(self, state: str, code_verifier: str) -> str:
        return f"https://accounts.example/auth?state={state}"

    async def exchange_code(self, code: str, code_verifier: str) -> GoogleTokens:
        self.exchanged.append((code, code_verifier))
        if self.fail:
            raise CalendarError("calendar authorization failed")
        return GoogleTokens(
            access_token="access-secret",  # noqa: S106
            refresh_token="refresh-secret",  # noqa: S106
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            scope=self.scope,
        )


class FakeProviders:
    """Stands in for `CalendarProviders`: no network, one shared fake calendar per provider."""

    def __init__(
        self, *, google: bool = True, flavor: Literal["google", "caldav"] = "google"
    ) -> None:
        self.google_enabled = google
        self.oauth = FakeGoogleOAuth()
        self.calendar = FakeCalendarProvider(
            [CalendarInfo(id="me@example.com", name="Me", primary=True)], flavor=flavor
        )
        self.caldav_calls: list[tuple[str, str]] = []
        self.on_tokens: Callable[[GoogleTokens], Awaitable[None]] | None = None
        self.last_tokens: GoogleTokens | None = None

    def google_oauth(self) -> FakeGoogleOAuth:
        return self.oauth

    def google(
        self,
        tokens: GoogleTokens,
        on_tokens: Callable[[GoogleTokens], Awaitable[None]] | None = None,
    ) -> CalendarProvider:
        self.on_tokens = on_tokens
        self.last_tokens = tokens
        return self.calendar

    def caldav(self, url: str, username: str, password: SecretStr) -> CalendarProvider:
        self.caldav_calls.append((url, username))
        return self.calendar


@pytest.fixture
def fake_providers() -> FakeProviders:
    return FakeProviders()


def use_providers(actor: Actor, providers: FakeProviders) -> None:
    actor.app.dependency_overrides[get_providers] = lambda: providers  # type: ignore[attr-defined]


@pytest.fixture(autouse=True)
def _fresh_cipher(monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    """`get_cipher` reads the process settings: give it a known key, and reset it afterwards."""
    from rumbo.common.crypto import get_cipher
    from rumbo.config import get_settings

    monkeypatch.setenv("RUMBO_SECRET_KEY", "test-secret")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://x:x@localhost/x")
    get_settings.cache_clear()
    get_cipher.cache_clear()
    yield
    get_cipher.cache_clear()
    get_settings.cache_clear()
