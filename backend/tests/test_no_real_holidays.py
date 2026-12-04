"""Every test is guarded against real Nager.Date calls."""

import httpx
import pytest

from rumbo.integrations.holidays import HolidayError, NagerHolidaySource


async def test_source_without_transport_never_sends_a_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent: list[httpx.Request] = []

    async def record(self, request, **kwargs):  # type: ignore[no-untyped-def]
        sent.append(request)
        raise AssertionError("a real HTTP request was sent")

    monkeypatch.setattr(httpx.AsyncClient, "send", record)
    source = NagerHolidaySource("https://date.nager.at")

    with pytest.raises(HolidayError):
        await source.fetch("DE", 2026)
    assert sent == []


async def test_source_with_injected_transport_still_answers() -> None:
    body = [{"date": "2026-12-25", "localName": "Weihnachten", "name": "Christmas", "global": True}]
    source = NagerHolidaySource(
        "https://nager.test",
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=body)),
    )

    days = await source.fetch("DE", 2026)
    assert [h.name for h in days] == ["Christmas"]
