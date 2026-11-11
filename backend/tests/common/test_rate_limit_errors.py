"""Rate-limited endpoints raise a plain HTTPException(429) with Retry-After (code comes from the
status mapping in common/errors.py); sync rejections carry their code via CodedHTTPException."""

import inspect
import uuid
from types import SimpleNamespace
from typing import Any, cast

import pytest
from fastapi import HTTPException, Request

from rumbo.bookings import inbox_router
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.main import create_app
from rumbo.sync import service as sync_service
from rumbo.sync.tables import SyncRejected
from rumbo.trips import itinerary_router
from rumbo.trips.invite_limit import enforce_invite_limits


def _request(**state: Any) -> Request:
    return cast(Request, SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(**state))))


def _assert_plain_429(exc: pytest.ExceptionInfo[BaseException], retry_after: str) -> None:
    assert type(exc.value) is HTTPException
    assert exc.value.status_code == 429
    assert exc.value.headers == {"Retry-After": retry_after}


def test_invite_over_limit_is_plain_429_with_retry_after() -> None:
    request = _request()
    settings = SimpleNamespace(invite_rate_limit=0, invite_email_rate_limit=0)
    with pytest.raises(HTTPException) as exc:
        enforce_invite_limits(request, cast(Any, settings), uuid.uuid4(), "a@example.com")
    _assert_plain_429(exc, "3600")


async def test_rotate_over_limit_is_plain_429_with_retry_after() -> None:
    request = _request(inbox_rotate_limiter=RateLimiter(0, 3600.0))
    settings = SimpleNamespace(imap_address="trips@example.com")
    user = SimpleNamespace(id=uuid.uuid4())
    with pytest.raises(HTTPException) as exc:
        await inbox_router.rotate_forwarding_address(
            request, cast(Any, user), cast(Any, None), cast(Any, settings)
        )
    _assert_plain_429(exc, "3600")


async def test_recompute_over_limit_is_plain_429_with_retry_after() -> None:
    request = _request(recompute_limiter=RateLimiter(0, 60))
    access = SimpleNamespace(trip=SimpleNamespace(id=uuid.uuid4()))
    with pytest.raises(HTTPException) as exc:
        await itinerary_router.recompute_legs(
            request, uuid.uuid4(), cast(Any, access), cast(Any, None), cast(Any, None)
        )
    _assert_plain_429(exc, "60")


def test_each_app_gets_its_own_place_quota() -> None:
    first, second = create_app(), create_app()
    assert isinstance(first.state.place_quota, RateLimiter)
    assert first.state.place_quota is not second.state.place_quota


def test_sync_push_requires_the_place_quota() -> None:
    # No fallback limiter: a caller that forgets it would silently drop the daily cap.
    parameter = inspect.signature(sync_service.push).parameters["place_quota"]
    assert parameter.default is inspect.Parameter.empty


def test_sync_rejected_is_a_coded_http_exception() -> None:
    error = SyncRejected(429, "place_quota", "Daily limit for creating places reached")
    assert isinstance(error, CodedHTTPException)
    assert error.code == "place_quota"
    assert error.status_code == 429
