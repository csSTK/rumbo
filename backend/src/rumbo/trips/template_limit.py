import uuid

from fastapi import HTTPException, Request, status

from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings

_WINDOW_SECONDS = 60.0


def enforce_template_limit(request: Request, settings: Settings, user_id: uuid.UUID) -> None:
    """Raise 429 (rate_limited) when the user did too many whole-trip writes this minute. One
    counter (`TEMPLATE_RATE_LIMIT`, `app.state.template_limiter`) is shared by trip duplicates and
    the template save/use endpoints. Call after authorization and before anything is written."""
    state = request.app.state
    if not hasattr(state, "template_limiter"):
        state.template_limiter = RateLimiter(settings.template_rate_limit, _WINDOW_SECONDS)
    limiter: RateLimiter = state.template_limiter
    if not limiter.allow(str(user_id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many requests",
            headers={"Retry-After": str(int(_WINDOW_SECONDS))},
        )
