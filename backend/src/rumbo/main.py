from fastapi import APIRouter, FastAPI
from pydantic import BaseModel

from rumbo.common.errors import register_error_handlers


class HealthResponse(BaseModel):
    status: str


def create_app() -> FastAPI:
    app = FastAPI(title="Rumbo", docs_url="/api/docs", openapi_url="/api/openapi.json")
    register_error_handlers(app)

    api = APIRouter(prefix="/api")

    @api.get("/health")
    async def health() -> HealthResponse:
        return HealthResponse(status="ok")

    app.include_router(api)
    return app


app = create_app()
