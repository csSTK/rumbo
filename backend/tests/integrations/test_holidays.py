from datetime import date

import httpx
import pytest

from rumbo.integrations.daily_cap import DailyCap
from rumbo.integrations.holidays import HolidayError, NagerHolidaySource, PublicHoliday


def _row(day: str, local: str, name: str, is_global: bool = True) -> dict[str, object]:
    return {
        "date": day,
        "localName": local,
        "name": name,
        "countryCode": "DE",
        "fixed": True,
        "global": is_global,
        "counties": None,
        "types": ["Public"],
    }


def _source(
    handler,
    daily_cap: DailyCap | None = None,  # type: ignore[no-untyped-def]
) -> NagerHolidaySource:
    return NagerHolidaySource(
        "https://nager.test", transport=httpx.MockTransport(handler), daily_cap=daily_cap
    )


async def test_keeps_global_rows_and_maps_fields() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json=[
                _row("2026-12-25", "Weihnachten", "Christmas Day"),
                _row("2026-06-04", "Fronleichnam", "Corpus Christi", is_global=False),
                _row("2026-01-01", "Neujahr", "New Year's Day"),
            ],
        )

    result = await _source(handler).fetch("de", 2026)

    assert result == [
        PublicHoliday(date(2026, 12, 25), "Weihnachten", "Christmas Day"),
        PublicHoliday(date(2026, 1, 1), "Neujahr", "New Year's Day"),
    ]
    assert str(seen[0].url) == "https://nager.test/api/v3/PublicHolidays/2026/DE"


async def test_empty_list_gives_empty_result() -> None:
    assert await _source(lambda r: httpx.Response(200, json=[])).fetch("DE", 2026) == []


@pytest.mark.parametrize("status", [404, 204])
async def test_unsupported_country_status_gives_empty_result(status: int) -> None:
    assert await _source(lambda r: httpx.Response(status)).fetch("DE", 2026) == []


@pytest.mark.parametrize("code", ["ZZ", "zz", "", "D", "DEU", "1A", "D/", "../", "DE ", "ÄÖ"])
async def test_invalid_country_gives_empty_result_without_request(code: str) -> None:
    sent: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json=[])

    assert await _source(handler).fetch(code, 2026) == []
    assert sent == []


async def test_server_error_raises() -> None:
    with pytest.raises(HolidayError):
        await _source(lambda r: httpx.Response(500)).fetch("DE", 2026)


async def test_timeout_raises() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    with pytest.raises(HolidayError):
        await _source(handler).fetch("DE", 2026)


async def test_connection_error_raises() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down", request=request)

    with pytest.raises(HolidayError):
        await _source(handler).fetch("DE", 2026)


@pytest.mark.parametrize(
    "content",
    [
        b"not json",
        b'{"a": 1}',
        b'[{"date": "2026-12-25"}]',
        b'[{"date": "nope", "localName": "a", "name": "b", "global": true}]',
        b'[{"date": "2026-12-25", "localName": 1, "name": "b", "global": true}]',
    ],
)
async def test_malformed_or_mismatching_body_raises(content: bytes) -> None:
    with pytest.raises(HolidayError):
        await _source(lambda r: httpx.Response(200, content=content)).fetch("DE", 2026)


async def test_exhausted_daily_cap_raises_without_request() -> None:
    sent: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json=[])

    source = _source(handler, DailyCap(1))
    assert await source.fetch("DE", 2026) == []
    with pytest.raises(HolidayError):
        await source.fetch("DE", 2027)
    assert len(sent) == 1


async def test_invalid_country_does_not_use_the_daily_cap() -> None:
    cap = DailyCap(1)
    source = _source(lambda r: httpx.Response(200, json=[]), cap)
    assert await source.fetch("ZZ", 2026) == []
    assert cap.take()


async def test_names_lose_control_characters_and_are_truncated() -> None:
    long_name = "A" * 300
    body = [
        _row("2026-12-25", "Weih\x00nach\nten‮\x1b[31m", "  Christ\tmas\r\n "),
        _row("2026-12-26", long_name, long_name),
    ]

    result = await _source(lambda r: httpx.Response(200, json=body)).fetch("DE", 2026)

    assert result[0].local_name == "Weihnachten[31m"
    assert result[0].name == "Christmas"
    assert result[1].local_name == "A" * 120
    assert result[1].name == "A" * 120
