import uuid
from dataclasses import dataclass

from fastapi import HTTPException, Request, status

from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings

_WINDOW_SECONDS = 3600.0


class RateLimited(HTTPException):
    code = "rate_limited"


@dataclass
class InviteLimiters:
    """Invite mail limits: per inviting user, and per invited address (so one victim cannot be
    spammed from many trips or accounts)."""

    per_user: RateLimiter
    per_email: RateLimiter

    def __init__(self, per_user: int, per_email: int) -> None:
        self.per_user = RateLimiter(per_user, _WINDOW_SECONDS)
        self.per_email = RateLimiter(per_email, _WINDOW_SECONDS)


def enforce_invite_limits(
    request: Request, settings: Settings, user_id: uuid.UUID, email: str
) -> None:
    """Raise 429 (rate_limited) when this invite would exceed a limit. Call after authorization
    and before anything is created or mailed."""
    state = request.app.state
    if not hasattr(state, "invite_limiters"):
        state.invite_limiters = InviteLimiters(
            settings.invite_rate_limit, settings.invite_email_rate_limit
        )
    limiters: InviteLimiters = state.invite_limiters
    # Both allow() calls always run, so a refusal on one still consumes the other's quota.
    user_ok = limiters.per_user.allow(str(user_id))
    email_ok = limiters.per_email.allow(email.strip().lower())
    if not (user_ok and email_ok):
        raise RateLimited(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many invites, try again later",
            headers={"Retry-After": str(int(_WINDOW_SECONDS))},
        )
