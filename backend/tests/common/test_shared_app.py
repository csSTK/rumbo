"""The session-shared app starts every test clean: no overrides, quota or lazy app.state."""

from fastapi import FastAPI
from httpx import AsyncClient

from rumbo.common.db import get_session
from rumbo.config import get_settings
from rumbo.main import create_app
from tests.conftest import reset_shared_app


def test_reset_drops_overrides_quota_and_lazy_state() -> None:
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: None
    old_quota = app.state.place_quota
    old_quota.allow("leaky-user")
    app.state.some_lazy_limiter = object()

    reset_shared_app(app)

    assert app.dependency_overrides == {}
    assert not hasattr(app.state, "some_lazy_limiter")
    assert app.state.place_quota is not old_quota


async def test_client_overrides_only_the_session_dependency(
    app: FastAPI, client: AsyncClient
) -> None:
    assert set(app.dependency_overrides) == {get_session}
