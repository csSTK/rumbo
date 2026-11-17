# Reuse the actor fixtures; AI suggestion tests mock only the LLM adapter (`llm`) and weather.
import pytest

from tests.assistant.conftest import _fresh_cipher
from tests.auth.conftest import mailer, settings
from tests.trips.conftest import make_actor

__all__ = ["_fresh_cipher", "mailer", "make_actor", "settings"]


@pytest.fixture(autouse=True)
def no_real_weather(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never reach Open-Meteo; weather tests override `get_weather_source`."""
    from rumbo.integrations.weather import OpenMeteoClient, WeatherError

    async def offline(self, point, start, end):  # type: ignore[no-untyped-def]
        raise WeatherError("offline in tests")

    monkeypatch.setattr(OpenMeteoClient, "forecast", offline)
