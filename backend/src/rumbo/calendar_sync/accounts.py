"""Building provider clients for a user's connected calendar account.

`CalendarProviders` is the one seam: the API (and later the push and pull jobs) get it through a
dependency, so tests inject `FakeCalendarProvider` instead of the network. Credentials are stored
as `SecretCipher` tokens of a small JSON document and are only decrypted here.
"""

import json
import logging
from datetime import datetime
from typing import Any
from urllib.parse import urlsplit

from pydantic import SecretStr
from sqlalchemy import update
from sqlalchemy.ext.asyncio import async_object_session
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.calendar_sync.models import CalendarAccount
from rumbo.common.crypto import SecretDecryptionError, get_cipher
from rumbo.config import Settings
from rumbo.integrations.calendar.base import AuthRevoked, CalendarProvider
from rumbo.integrations.calendar.caldav import CalDavProvider
from rumbo.integrations.calendar.google import (
    GoogleCalendarProvider,
    GoogleOAuth,
    GoogleTokens,
    TokensCallback,
)

log = logging.getLogger(__name__)


class CalendarProviders:
    """Factory for the provider adapters; replaced in tests."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings

    @property
    def google_enabled(self) -> bool:
        return self._settings.google_calendar_enabled

    def google_oauth(self) -> GoogleOAuth:
        s = self._settings
        if not s.google_calendar_enabled or s.google_calendar_client_secret is None:
            raise RuntimeError("Google Calendar is not configured")
        assert s.google_calendar_client_id and s.calendar_oauth_redirect_url  # noqa: S101
        return GoogleOAuth(
            s.google_calendar_client_id,
            s.google_calendar_client_secret,
            s.calendar_oauth_redirect_url,
        )

    def google(
        self, tokens: GoogleTokens, on_tokens: TokensCallback | None = None
    ) -> CalendarProvider:
        return GoogleCalendarProvider(self.google_oauth(), tokens, on_tokens=on_tokens)

    def caldav(self, url: str, username: str, password: SecretStr) -> CalendarProvider:
        return CalDavProvider(url, username, password)


def available_providers(providers: CalendarProviders) -> list[str]:
    return ["google", "caldav"] if providers.google_enabled else ["caldav"]


def caldav_hint(url: str, username: str) -> str:
    """Display text 'user@host' without path or query."""
    host = urlsplit(url.strip()).hostname or ""
    if "@" in username:
        return f"{username} ({host})"
    return f"{username}@{host}"


def encrypt_google_tokens(tokens: GoogleTokens) -> str:
    return get_cipher().encrypt(
        json.dumps(
            {
                "access_token": tokens.access_token,
                "refresh_token": tokens.refresh_token,
                "expires_at": tokens.expires_at.isoformat(),
                "scope": tokens.scope,
            }
        )
    )


def encrypt_caldav_credentials(username: str, password: SecretStr) -> str:
    return get_cipher().encrypt(
        json.dumps({"username": username, "password": password.get_secret_value()})
    )


def _decrypt(account: CalendarAccount) -> dict[str, Any]:
    try:
        data = json.loads(get_cipher().decrypt(account.credentials_encrypted))
    except SecretDecryptionError, ValueError:
        raise AuthRevoked("stored calendar credentials are unusable") from None
    if not isinstance(data, dict):
        raise AuthRevoked("stored calendar credentials are unusable")
    return data


def provider_for(account: CalendarAccount, providers: CalendarProviders) -> CalendarProvider:
    """The adapter for a stored account. Refreshed Google tokens are written back to the account
    row (committed at once, `updated_at` untouched). Unreadable credentials raise AuthRevoked."""
    data = _decrypt(account)
    try:
        if account.provider == "google":
            tokens = GoogleTokens(
                access_token=str(data["access_token"]),
                refresh_token=str(data["refresh_token"]),
                expires_at=datetime.fromisoformat(str(data["expires_at"])),
                scope=str(data.get("scope", "")),
            )

            # The ciphertext this run read. The write only applies while the row still holds it, so
            # a reconnect that stored new credentials meanwhile is never overwritten by the old
            # grant's refreshed tokens (a Fernet token is unique per encryption).
            current = account.credentials_encrypted

            async def persist(new: GoogleTokens) -> None:
                nonlocal current
                # Keep `updated_at`: it dates a disconnect, and a refresh every hour must not
                # restart the 24-hour cleanup limit. Committed at once, so no transaction stays
                # open during the provider call that follows the refresh.
                encrypted = encrypt_google_tokens(new)
                session = async_object_session(account)
                if session is None:
                    account.credentials_encrypted = encrypted
                    return
                result = await session.execute(
                    update(CalendarAccount)
                    .where(
                        CalendarAccount.id == account.id,
                        CalendarAccount.credentials_encrypted == current,
                    )
                    .values(credentials_encrypted=encrypted, updated_at=CalendarAccount.updated_at)
                )
                await session.commit()
                if getattr(result, "rowcount", 1) == 0:
                    log.info("calendar credentials changed during a refresh; not stored")
                    return
                current = encrypted
                set_committed_value(account, "credentials_encrypted", encrypted)

            return providers.google(tokens, persist)
        if account.caldav_url is None:
            raise AuthRevoked("stored calendar credentials are unusable")
        return providers.caldav(
            account.caldav_url, str(data["username"]), SecretStr(str(data["password"]))
        )
    except KeyError, ValueError:
        raise AuthRevoked("stored calendar credentials are unusable") from None
