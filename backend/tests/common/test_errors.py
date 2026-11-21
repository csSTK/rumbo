from collections.abc import Callable

import httpx
from fastapi import FastAPI, HTTPException
from httpx import AsyncClient

from rumbo.ai_settings.errors import AiError
from rumbo.bookings.errors import InboxNotConfigured
from rumbo.common.errors import CodedHTTPException, register_error_handlers


def make_app() -> FastAPI:
    app = FastAPI()
    register_error_handlers(app)

    @app.get("/dict")
    async def dict_detail() -> None:
        raise HTTPException(400, detail={"field": "start_date", "reason": "before end"})

    @app.get("/list")
    async def list_detail() -> None:
        raise HTTPException(409, detail=["stop-a", "stop-b"])

    @app.get("/text")
    async def text_detail() -> None:
        raise HTTPException(404, detail="Trip not found")

    @app.get("/coded")
    async def coded() -> None:
        raise CodedHTTPException(418, "TEAPOT", "I am a teapot")

    @app.get("/fake-code")
    async def fake_code() -> None:
        exc = HTTPException(400, detail="nope")
        exc.code = "SNEAKY"  # type: ignore[attr-defined]
        raise exc

    return app


async def get(path: str) -> httpx.Response:
    transport = httpx.ASGITransport(app=make_app())
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.get(path)


async def test_dict_detail_is_readable_json_not_python_repr() -> None:
    response = await get("/dict")
    assert response.status_code == 400
    body = response.json()
    assert set(body) == {"code", "message"}
    assert body["code"] == "bad_request"
    assert body["message"] == '{"field": "start_date", "reason": "before end"}'
    assert "{'" not in body["message"]


async def test_list_detail_is_readable_json_not_python_repr() -> None:
    response = await get("/list")
    assert response.status_code == 409
    assert response.json()["message"] == '["stop-a", "stop-b"]'


async def test_string_detail_is_unchanged() -> None:
    response = await get("/text")
    assert response.status_code == 404
    assert response.json() == {"code": "not_found", "message": "Trip not found"}


async def test_coded_exception_code_wins() -> None:
    response = await get("/coded")
    assert response.status_code == 418
    assert response.json() == {"code": "TEAPOT", "message": "I am a teapot"}


async def test_plain_http_exception_with_stray_code_attribute_is_ignored() -> None:
    response = await get("/fake-code")
    assert response.json()["code"] == "bad_request"


def test_feature_errors_use_the_shared_base() -> None:
    assert issubclass(AiError, CodedHTTPException)
    assert issubclass(InboxNotConfigured, CodedHTTPException)


async def test_converted_feature_errors_keep_their_codes_through_the_handler() -> None:
    from rumbo.budget.fx import FxRateUnavailableError, UnknownCurrencyError
    from rumbo.trips.service import _MemberHasBudgetEntries

    app = FastAPI()
    register_error_handlers(app)
    errors = {
        "member": (_MemberHasBudgetEntries(), 409, "member_has_budget_entries"),
        "currency": (UnknownCurrencyError("XXX"), 422, "UNKNOWN_CURRENCY"),
        "fx": (FxRateUnavailableError(), 503, "FX_RATE_UNAVAILABLE"),
    }

    def route(exc: Exception) -> Callable[[], None]:
        def raiser() -> None:
            raise exc

        return raiser

    for name, (exc, _, _) in errors.items():
        app.add_api_route(f"/{name}", route(exc), response_model=None)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for name, (_, status, code) in errors.items():
            response = await client.get(f"/{name}")
            assert response.status_code == status
            assert response.json()["code"] == code


def test_coded_errors_are_fastapi_http_exceptions() -> None:
    # Handlers across the app catch fastapi.HTTPException; coded errors must be caught too.
    from rumbo.budget.fx import UnknownCurrencyError

    assert issubclass(CodedHTTPException, HTTPException)
    assert isinstance(UnknownCurrencyError("ZZZ"), HTTPException)
    assert issubclass(AiError, HTTPException)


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
    app = client._transport.app  # type: ignore[attr-defined]

    @app.get("/api/_test_headers")
    async def _boom() -> None:
        raise HTTPException(429, "slow down", headers={"Retry-After": "7"})

    response = await client.get("/api/_test_headers")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "7"
    assert response.json()["code"] == "rate_limited"
