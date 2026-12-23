"""Every per-IP limiter counts an IPv6 /64 as one client."""

import uuid
from collections.abc import Callable
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from httpx import AsyncClient, Response
from starlette.datastructures import Headers

from rumbo.auth.limits import CODE_IP_LIMIT
from rumbo.calendar_sync import router as calendar_sync_router
from rumbo.config import Settings, get_settings

TOKEN = "x" * 43


def _address(i: int) -> str:
    return f"2001:db8:1:2::{i + 1:x}"


@pytest.fixture
def proxied(app: FastAPI) -> Settings:
    """Settings that trust the test client's peer as proxy, so X-Forwarded-For sets the address."""
    settings = get_settings().model_copy(update={"trusted_proxies": "127.0.0.1"})
    app.dependency_overrides[get_settings] = lambda: settings
    return settings


@pytest.mark.parametrize(
    ("method", "path", "body", "limit"),
    [
        ("POST", "/api/auth/code", {"code": "000000"}, lambda s: CODE_IP_LIMIT),
        ("GET", f"/api/shared/{TOKEN}", None, lambda s: s.share_rate_limit),
        ("GET", f"/api/join/{TOKEN}", None, lambda s: s.join_ip_rate_limit),
        ("GET", f"/api/calendar/{TOKEN}.ics", None, lambda s: s.calendar_feed_rate_limit),
    ],
    ids=["code", "share", "join", "calendar-feed"],
)
async def test_addresses_of_one_ipv6_64_share_the_ip_limit(
    client: AsyncClient,
    proxied: Settings,
    method: str,
    path: str,
    body: dict[str, str] | None,
    limit: Callable[[Settings], int],
) -> None:
    async def call(address: str) -> Response:
        return await client.request(method, path, json=body, headers={"x-forwarded-for": address})

    allowed = limit(proxied)
    for i in range(allowed):
        assert (await call(_address(i))).status_code != 429
    assert (await call(_address(allowed))).status_code == 429
    assert (await call("2001:db8:1:3::1")).status_code != 429


def test_calendar_connect_counts_one_ipv6_64_as_one_client() -> None:
    app = FastAPI()
    settings = get_settings()

    def connect(address: str) -> None:
        request = SimpleNamespace(app=app, client=SimpleNamespace(host=address), headers=Headers())
        user = SimpleNamespace(id=uuid.uuid4())  # a fresh user: only the IP limit can bite
        calendar_sync_router._connect_limit(request, user, settings)  # type: ignore[arg-type]

    for i in range(calendar_sync_router._IP_LIMIT):
        connect(_address(i))
    with pytest.raises(HTTPException) as refused:
        connect(_address(calendar_sync_router._IP_LIMIT))
    assert refused.value.status_code == 429
    connect("2001:db8:1:3::1")
