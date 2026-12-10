"""Per-process limiters for login mails (state on the app, so a test app starts clean)."""

from dataclasses import dataclass

from fastapi import Request

from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings

# Silent limits (the response never changes, so they leak nothing).
EMAIL_LIMIT = 5
IP_LIMIT = 20
WINDOW_SECONDS = 3600


@dataclass
class LinkLimiters:
    by_email: RateLimiter
    by_ip: RateLimiter
    # One key for the whole instance: login mails per hour, however they were triggered.
    instance: RateLimiter


def link_limiters(request: Request, settings: Settings) -> LinkLimiters:
    state = request.app.state
    if not hasattr(state, "link_limiters"):
        state.link_limiters = LinkLimiters(
            RateLimiter(EMAIL_LIMIT, WINDOW_SECONDS),
            RateLimiter(IP_LIMIT, WINDOW_SECONDS),
            RateLimiter(settings.magic_link_hourly_limit, WINDOW_SECONDS),
        )
    limiters: LinkLimiters = state.link_limiters
    return limiters


# Typing a login code: each try counts. The per-row cap (5 tries) is the main brake; these keep a
# flood of rows or addresses from being guessed in bulk.
CODE_IP_LIMIT = 20
CODE_INSTANCE_LIMIT = 300


@dataclass
class CodeLimiters:
    by_ip: RateLimiter
    instance: RateLimiter


def code_limiters(request: Request) -> CodeLimiters:
    state = request.app.state
    if not hasattr(state, "code_limiters"):
        state.code_limiters = CodeLimiters(
            RateLimiter(CODE_IP_LIMIT, WINDOW_SECONDS),
            RateLimiter(CODE_INSTANCE_LIMIT, WINDOW_SECONDS),
        )
    limiters: CodeLimiters = state.code_limiters
    return limiters
