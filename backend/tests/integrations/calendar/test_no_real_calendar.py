import httpx
import pytest

from rumbo.integrations.calendar.google import GoogleCalendarProvider, GoogleOAuth, GoogleTokens
from tests.integrations.calendar.helpers import NOW, make_oauth, make_tokens


async def test_unmocked_google_call_fails_the_test() -> None:
    provider = GoogleCalendarProvider(make_oauth(), make_tokens(), clock=lambda: NOW)
    with pytest.raises(AssertionError, match="real Google endpoint"):
        await provider.list_calendars()
    await provider.aclose()


async def test_unmocked_token_exchange_fails_the_test() -> None:
    oauth = GoogleOAuth("id", make_oauth()._client_secret, "https://app.test/cb")
    with pytest.raises(AssertionError, match="real Google endpoint"):
        await oauth.exchange_code("code", "verifier")


async def test_mock_transport_is_not_blocked() -> None:
    transport = httpx.MockTransport(lambda r: httpx.Response(200, json={"items": []}))
    provider = GoogleCalendarProvider(
        make_oauth(), make_tokens(), transport=transport, clock=lambda: NOW
    )
    assert await provider.list_calendars() == []
    await provider.aclose()


def test_helpers_types() -> None:
    assert isinstance(make_tokens(), GoogleTokens)
