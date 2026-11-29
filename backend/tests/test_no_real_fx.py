"""Every test is guarded against live ECB calls, including sync expense pushes that reach
`get_rate_source()` without a dependency override."""

import httpx
import pytest

from rumbo.integrations.fx import EcbClient, FxFetchError

ECB_XML = b"""<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01"
  xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <Cube>
    <Cube time="2026-11-27">
      <Cube currency="USD" rate="1.0912"/>
    </Cube>
  </Cube>
</gesmes:Envelope>"""


async def test_client_without_transport_never_sends_a_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent: list[httpx.Request] = []

    async def record(self, request, **kwargs):  # type: ignore[no-untyped-def]
        sent.append(request)
        raise AssertionError("a real HTTP request was sent")

    monkeypatch.setattr(httpx.AsyncClient, "send", record)
    client = EcbClient()

    with pytest.raises(FxFetchError):
        await client.fetch_daily()
    with pytest.raises(FxFetchError):
        await client.fetch_history()
    assert sent == []


async def test_client_with_injected_transport_still_answers() -> None:
    client = EcbClient(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, content=ECB_XML))
    )

    daily = await client.fetch_daily()
    assert daily.rates["USD"] is not None
    assert str(daily.rate_date) == "2026-11-27"
