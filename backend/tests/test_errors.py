from httpx import AsyncClient


async def test_unknown_route_returns_json_error_shape(client: AsyncClient) -> None:
    response = await client.get("/api/nope")
    assert response.status_code == 404
    body = response.json()
    assert set(body) == {"code", "message"}
    assert body["code"] == "not_found"


async def test_method_not_allowed_returns_json_error_shape(client: AsyncClient) -> None:
    response = await client.post("/api/health")
    assert response.status_code == 405
    assert set(response.json()) == {"code", "message"}


async def test_error_shape_is_not_hidden_behind_detail_key(client: AsyncClient) -> None:
    response = await client.get("/nothing-here")
    assert "detail" not in response.json()


async def test_http_exception_headers_reach_the_client(client: AsyncClient) -> None:
    from fastapi import HTTPException

    app = client._transport.app  # type: ignore[attr-defined]

    @app.get("/api/_test_headers")
    async def _boom() -> None:
        raise HTTPException(429, "slow down", headers={"Retry-After": "7"})

    response = await client.get("/api/_test_headers")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "7"
    assert response.json()["code"] == "rate_limited"
