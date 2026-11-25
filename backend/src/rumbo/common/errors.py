import json
from collections.abc import Mapping
from typing import Any, cast

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from starlette.exceptions import HTTPException as StarletteHTTPException

from rumbo.integrations.routing.base import RoutingNotConfiguredError

_STATUS_CODES = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    422: "validation_error",
    429: "rate_limited",
}


class CodedHTTPException(HTTPException):
    """HTTP error that carries its own machine-readable code (e.g. AI_KEY_REQUIRED)."""

    def __init__(
        self, status_code: int, code: str, message: str, headers: dict[str, str] | None = None
    ) -> None:
        super().__init__(status_code=status_code, detail=message, headers=headers)
        self.code = code


class StorageUnavailable(CodedHTTPException):
    """503 storage_unavailable: a stored file could not be written or removed."""

    def __init__(self) -> None:
        super().__init__(503, "storage_unavailable", "File storage is unavailable, try again later")


class ErrorResponse(BaseModel):
    code: str
    message: str


def _error(
    status: int, code: str, message: str, headers: Mapping[str, str] | None = None
) -> JSONResponse:
    return JSONResponse(
        ErrorResponse(code=code, message=message).model_dump(), status_code=status, headers=headers
    )


def _detail_message(detail: Any) -> str:
    # Text details pass through; structured ones become readable JSON, not a Python repr.
    if isinstance(detail, str):
        return detail
    return json.dumps(detail, ensure_ascii=False, default=str)


async def _http_exception_handler(_: Request, error: Exception) -> JSONResponse:
    exc = cast(StarletteHTTPException, error)
    # A CodedHTTPException carries its own machine code (e.g. AI_KEY_REQUIRED).
    code = exc.code if isinstance(exc, CodedHTTPException) else None
    code = code or _STATUS_CODES.get(exc.status_code, "error")
    return _error(exc.status_code, code, _detail_message(exc.detail), exc.headers)


async def _validation_handler(_: Request, error: Exception) -> JSONResponse:
    exc = cast(RequestValidationError, error)
    first = exc.errors()[0] if exc.errors() else {}
    loc = ".".join(str(p) for p in first.get("loc", ()))
    message = f"{loc}: {first.get('msg', 'invalid request')}" if loc else "invalid request"
    return _error(422, "validation_error", message)


async def _routing_not_configured_handler(_: Request, __: Exception) -> JSONResponse:
    # Only `get_transit_router` raises this outside a service call (the others are caught there).
    return _error(503, "transit_not_configured", "Transit planning is not configured")


async def _unhandled_handler(_: Request, __: Exception) -> JSONResponse:
    return _error(500, "internal_error", "Internal server error")


def register_error_handlers(app: FastAPI) -> None:
    app.add_exception_handler(StarletteHTTPException, _http_exception_handler)
    app.add_exception_handler(RequestValidationError, _validation_handler)
    app.add_exception_handler(RoutingNotConfiguredError, _routing_not_configured_handler)
    app.add_exception_handler(Exception, _unhandled_handler)
