"""Every test is guarded against real Open-Meteo calls, not only the planner and checklist tests."""

from datetime import date

import httpx
import pytest

from rumbo.integrations.weather import OpenMeteoClient, WeatherError

DAY = date(2026, 11, 12)


async def test_client_without_transport_never_sends_a_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent: list[httpx.Request] = []

    async def record(self, request, **kwargs):  # type: ignore[no-untyped-def]
        sent.append(request)
        raise AssertionError("a real HTTP request was sent")

    monkeypatch.setattr(httpx.AsyncClient, "send", record)
    client = OpenMeteoClient("https://api.open-meteo.com/v1/forecast")

    with pytest.raises(WeatherError):
        await client.forecast((-9.14, 38.72), DAY, DAY)
    assert sent == []


async def test_client_with_injected_transport_still_answers() -> None:
    body = {
        "daily": {
            "time": ["2026-11-12"],
            "weather_code": [3],
            "temperature_2m_max": [12.0],
            "temperature_2m_min": [6.0],
            "precipitation_sum": [0.0],
            "precipitation_probability_max": [10],
            "wind_gusts_10m_max": [30.0],
        }
    }
    client = OpenMeteoClient(
        "https://meteo.test/v1/forecast",
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=body)),
    )

    days = await client.forecast((-9.14, 38.72), DAY, DAY)
    assert [d.weather_code for d in days] == [3]
