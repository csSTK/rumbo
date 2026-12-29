"""One rule for U+0000 and lone surrogates in API input: a 422 instead of a database 500.

PostgreSQL text and jsonb cannot hold U+0000 and a lone surrogate cannot be written as UTF-8.
JSON bodies and query strings with one are refused before any route runs. The sync push is
exempt: it cleans each change in its schema so one bad row never blocks the others.
"""

import json
from urllib.parse import unquote

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from rumbo.common.text import has_unstorable_text

# Larger or unbounded bodies are passed on unchecked; JSON bodies of the API are far smaller.
_MAX_SCAN_BYTES = 4 * 1024 * 1024
# /api/sync: the only free text there is SyncChange.data, which its validator cleans per change
_EXEMPT_PATHS = frozenset({"/api/sync", "/api/sync/"})
_MESSAGE = "Text must not contain a NUL character or an unpaired surrogate"


def _refused() -> JSONResponse:
    return JSONResponse({"code": "validation_error", "message": _MESSAGE}, status_code=422)


class UnstorableTextMiddleware:
    """Pure ASGI: refuses JSON bodies and query strings holding U+0000 or a lone surrogate."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope.get("path") in _EXEMPT_PATHS:
            await self.app(scope, receive, send)
            return
        query = unquote(scope.get("query_string", b"").decode("latin-1"))
        if has_unstorable_text(query):
            await _refused()(scope, receive, send)
            return
        media_type = dict(scope["headers"]).get(b"content-type", b"").split(b";")[0].strip().lower()
        # FastAPI parses application/json and every +json subtype as JSON; so do we
        if media_type != b"application/json" and not media_type.endswith(b"+json"):
            await self.app(scope, receive, send)
            return

        messages: list[Message] = []
        body = b""
        complete = False
        while True:
            message = await receive()
            messages.append(message)
            if message["type"] != "http.request":
                break
            body += message.get("body", b"")
            if not message.get("more_body", False):
                complete = True
                break
            if len(body) > _MAX_SCAN_BYTES:
                break
        if complete and b"\\u" in body and self._unstorable(body):
            await _refused()(scope, receive, send)
            return

        replay = iter(messages)

        async def replayed() -> Message:
            return next(replay, None) or await receive()

        await self.app(scope, replayed, send)

    @staticmethod
    def _unstorable(body: bytes) -> bool:
        try:
            return has_unstorable_text(json.loads(body))
        except ValueError, RecursionError:
            return False  # not valid JSON: the route answers with its own 422
