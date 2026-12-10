import re

from httpx import AsyncClient

from rumbo.pois.emission_stickers import COUNTRY_STICKERS
from tests.auth.conftest import FakeMailer, sign_in


async def test_stickers_require_sign_in(auth_client: AsyncClient) -> None:
    r = await auth_client.get("/api/low-emission-zones/stickers")
    assert r.status_code == 401


async def test_stickers_return_every_entry_sorted_with_schema_fields(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/low-emission-zones/stickers")
    assert r.status_code == 200
    body = r.json()
    assert [item["country_code"] for item in body] == sorted(COUNTRY_STICKERS)
    assert len(body) == len(COUNTRY_STICKERS)
    for item in body:
        assert set(item) == {"country_code", "sticker", "requirement", "info_url", "as_of"}
        assert re.fullmatch(r"[A-Z]{2}", item["country_code"])
        assert re.fullmatch(r"[a-z_]+", item["sticker"])
        assert item["requirement"] in {"sticker", "registration"}
        assert item["info_url"].startswith("https://")
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", item["as_of"])


async def test_stickers_are_cacheable_for_a_week(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/low-emission-zones/stickers")
    assert r.headers["cache-control"] == "private, max-age=604800"
