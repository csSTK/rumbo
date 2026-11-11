"""Security headers added to every HTTP response, including unhandled 500s."""

from collections.abc import Awaitable, Callable
from inspect import isawaitable
from typing import Any

from fastapi import Request, Response
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

REFERRER_POLICY = "no-referrer"

ExceptionHandler = Callable[[Request, Any], Response | Awaitable[Response]]


class ReferrerPolicyMiddleware:
    """Pure ASGI: sets Referrer-Policy on every http response start message.

    Share tokens live in URLs; never leak them via Referer. Pure ASGI (not
    BaseHTTPMiddleware) so streamed bodies are passed through untouched.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_policy(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message).setdefault("Referrer-Policy", REFERRER_POLICY)
            await send(message)

        await self.app(scope, receive, send_with_policy)


def with_referrer_policy(handler: ExceptionHandler) -> ExceptionHandler:
    """Wraps an exception handler so its response also carries Referrer-Policy.

    Starlette's ServerErrorMiddleware sits outside every user middleware, so the
    500 it sends for an unhandled exception only has headers if the handler sets them.
    """

    async def wrapped(request: Request, exc: Any) -> Response:
        result = handler(request, exc)
        response = await result if isawaitable(result) else result
        response.headers.setdefault("Referrer-Policy", REFERRER_POLICY)
        return response

    return wrapped
