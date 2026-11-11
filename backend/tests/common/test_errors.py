import httpx
from fastapi import FastAPI, HTTPException

from rumbo.common.errors import register_error_handlers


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
