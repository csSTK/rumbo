import re

from httpx import AsyncClient

from rumbo.pois.tolls import COUNTRY_TOLLS
from tests.auth.conftest import FakeMailer, sign_in


async def test_tolls_requires_sign_in(auth_client: AsyncClient) -> None:
    r = await auth_client.get("/api/tolls")
    assert r.status_code == 401


async def test_tolls_returns_every_table_entry_sorted(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/tolls")
    assert r.status_code == 200
    body = r.json()
    assert [item["country_code"] for item in body] == sorted(COUNTRY_TOLLS)
    assert len(body) == len(COUNTRY_TOLLS)


async def test_tolls_schema_is_stable(auth_client: AsyncClient, mailer: FakeMailer) -> None:
    await sign_in(auth_client, mailer)
    body = (await auth_client.get("/api/tolls")).json()
    for item in body:
        assert set(item) == {"country_code", "toll_type", "info_url", "foreign_only"}
        assert isinstance(item["foreign_only"], bool)
        assert re.fullmatch(r"[A-Z]{2}", item["country_code"])
        assert item["toll_type"] in {"vignette", "distance", "none"}
        if item["toll_type"] == "none":
            assert item["info_url"] is None
        else:
            assert item["info_url"].startswith("https://")


async def test_tolls_values_match_the_table(auth_client: AsyncClient, mailer: FakeMailer) -> None:
    await sign_in(auth_client, mailer)
    body = {item["country_code"]: item for item in (await auth_client.get("/api/tolls")).json()}
    assert body["AT"] == {
        "country_code": "AT",
        "toll_type": "vignette",
        "info_url": "https://www.asfinag.at",
        "foreign_only": False,
    }
    assert body["DE"] == {
        "country_code": "DE",
        "toll_type": "none",
        "info_url": None,
        "foreign_only": False,
    }


async def test_tolls_marks_foreign_only_vignettes(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    body = {item["country_code"]: item for item in (await auth_client.get("/api/tolls")).json()}
    assert body["MD"]["foreign_only"] is True
    assert body["BY"]["foreign_only"] is True


async def test_tolls_is_cacheable_for_a_long_time(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/tolls")
    cache_control = r.headers["cache-control"]
    max_age = int(re.search(r"max-age=(\d+)", cache_control).group(1))  # type: ignore[union-attr]
    assert max_age >= 86400
