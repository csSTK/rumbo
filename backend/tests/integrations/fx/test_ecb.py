from datetime import date
from decimal import Decimal

import httpx
import pytest

from rumbo.integrations.fx import EcbClient, FxFetchError

XML = """<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01"
 xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
<gesmes:subject>Reference rates</gesmes:subject>
<gesmes:Sender><gesmes:name>European Central Bank</gesmes:name></gesmes:Sender>
<Cube><Cube time='2026-11-06'>
<Cube currency='USD' rate='1.0800'/><Cube currency='JPY' rate='163.25'/>
</Cube></Cube></gesmes:Envelope>"""


def _client(handler: httpx.MockTransport) -> EcbClient:
    return EcbClient(transport=handler)


def _body(text: str | bytes, status: int = 200) -> httpx.MockTransport:
    return httpx.MockTransport(lambda r: httpx.Response(status, content=text))


HIST = XML.replace(
    "<Cube><Cube time='2026-11-06'>",
    "<Cube><Cube time='2026-11-06'><Cube currency='USD' rate='1.08'/></Cube>"
    "<Cube time='2026-11-05'>",
)
DOCTYPE_XML = XML.replace("<gesmes:Envelope", '<!DOCTYPE x [<!ENTITY a "b">]><gesmes:Envelope', 1)


async def test_parses_daily_rates() -> None:
    result = await _client(_body(XML)).fetch_daily()
    assert result.rate_date == date(2026, 11, 6)
    assert result.rates == {"USD": Decimal("1.0800"), "JPY": Decimal("163.25")}


async def test_requests_the_ecb_daily_url() -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, text=XML)

    await _client(httpx.MockTransport(handler)).fetch_daily()
    assert seen == ["https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"]


@pytest.mark.parametrize(
    "xml",
    [
        "not xml at all",
        "",
        XML.replace("time='2026-11-06'", "time='yesterday'"),
        XML.replace("rate='1.0800'", "rate='abc'"),
        XML.replace("rate='1.0800'", "rate='0'"),
        XML.replace("rate='1.0800'", "rate='-1.2'"),
        XML.replace("rate='1.0800'", "rate='NaN'"),
        XML.replace("currency='USD'", "currency='usd1'"),
        XML.replace("currency='JPY'", "currency='USD'"),  # duplicate currency
        XML.replace("<Cube currency='USD' rate='1.0800'/><Cube currency='JPY' rate='163.25'/>", ""),
        XML.replace("http://www.ecb.int/vocabulary/2002-08-01/eurofxref", "http://evil.example"),
        XML.replace("<Cube><Cube time", "<Cube><Cube time='2026-11-05'></Cube><Cube time"),
        XML.replace("<?xml", '<!DOCTYPE x [<!ENTITY a "b">]><?xml', 1),
    ],
)
async def test_bad_payload_raises_fetch_error(xml: str) -> None:
    with pytest.raises(FxFetchError):
        await _client(_body(xml)).fetch_daily()


@pytest.mark.parametrize(
    "payload",
    [
        DOCTYPE_XML.encode("utf-16"),  # with BOM
        DOCTYPE_XML.encode("utf-16-le"),  # without BOM
        DOCTYPE_XML.encode("utf-16-be"),
        DOCTYPE_XML.encode("utf-32"),
        XML.encode("utf-16"),  # harmless but not UTF-8
        XML.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"').encode(),
        XML.replace("<gesmes:subject>", "\x00<gesmes:subject>").encode(),
        b"\xff\xfe" + XML.encode(),
    ],
)
async def test_non_utf8_payload_raises_fetch_error(payload: bytes) -> None:
    with pytest.raises(FxFetchError):
        await _client(_body(payload)).fetch_daily()


async def test_utf8_bom_is_accepted() -> None:
    result = await _client(_body(b"\xef\xbb\xbf" + XML.encode())).fetch_daily()
    assert result.rate_date == date(2026, 11, 6)


async def test_parses_history_with_several_dates() -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, text=HIST)

    result = await _client(httpx.MockTransport(handler)).fetch_history()
    assert seen == ["https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml"]
    assert [d.rate_date for d in result] == [date(2026, 11, 6), date(2026, 11, 5)]
    assert result[1].rates["JPY"] == Decimal("163.25")


async def test_history_allows_more_than_one_megabyte() -> None:
    big = HIST + " " * 1_500_000
    assert len(await _client(_body(big)).fetch_history()) == 2


async def test_history_rejects_duplicate_dates() -> None:
    with pytest.raises(FxFetchError):
        await _client(_body(HIST.replace("2026-11-05", "2026-11-06"))).fetch_history()


async def test_history_failure_raises_fetch_error() -> None:
    with pytest.raises(FxFetchError):
        await _client(_body(HIST, status=500)).fetch_history()


async def test_non_200_raises_fetch_error() -> None:
    with pytest.raises(FxFetchError):
        await _client(_body(XML, status=503)).fetch_daily()


async def test_network_error_raises_fetch_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("boom")

    with pytest.raises(FxFetchError):
        await _client(httpx.MockTransport(handler)).fetch_daily()


async def test_oversized_body_raises_fetch_error() -> None:
    with pytest.raises(FxFetchError):
        await _client(_body(XML + " " * 2_000_000)).fetch_daily()
