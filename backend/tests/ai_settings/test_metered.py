import uuid

import anyio
import anyio.lowlevel
import pytest
from sqlalchemy import select

from rumbo.ai_settings import service
from rumbo.ai_settings.metered import metered_client
from rumbo.ai_settings.models import AiUsage, UserAiProviderConfig
from rumbo.auth.models import User
from rumbo.config import Settings
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import (
    LlmAuthError,
    LlmConnectionError,
    LlmOutputError,
    LlmProviderError,
    LlmRateLimitError,
    LlmRefusalError,
    LlmRequest,
    LlmRequestError,
    LlmResponse,
    LlmTruncatedError,
    Usage,
)
from tests.ai_settings.conftest import KEY, put


class BlockingClient(LlmClient):
    provider = "anthropic"

    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.closed = False
        self.started = anyio.Event()

    async def complete(self, request: LlmRequest) -> LlmResponse:
        self.started.set()
        if self.error:
            raise self.error
        await anyio.sleep(30)
        raise AssertionError("not reached")

    def stream(self, request):  # type: ignore[no-untyped-def]
        raise NotImplementedError

    async def check_connection(self) -> None:
        return None

    async def aclose(self) -> None:
        await anyio.lowlevel.checkpoint()  # a real await: dies under cancellation unless shielded
        self.closed = True


class Access:
    def __init__(self, user_id: uuid.UUID, client: LlmClient) -> None:
        self.user_id, self.provider, self.model, self._client = user_id, "anthropic", "m", client

    def client(self) -> LlmClient:
        return self._client


REQ = LlmRequest(system="s", messages=[])


async def _user_id(db, make_actor, fake_factory):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await put(a, "/api/ai-settings/providers/anthropic", {"api_key": KEY})
    return (await db.execute(select(User.id))).scalar_one()


async def test_cancelled_call_still_records_usage_and_closes(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    client = BlockingClient()

    async def run(scope: anyio.CancelScope) -> None:
        with scope:
            async with metered_client(db_session, Access(uid, client), "chat", settings) as c:  # type: ignore[arg-type]
                await c.complete(REQ)

    scope = anyio.CancelScope()
    async with anyio.create_task_group() as tg:
        tg.start_soon(run, scope)
        # Cancel only once the provider call is running. A fixed sleep could cancel while the
        # reservation was still committing (slow under load), which kills the DB connection.
        with anyio.fail_after(30):
            await client.started.wait()
        scope.cancel()
    rows = (await db_session.scalars(select(AiUsage))).all()
    assert len(rows) == 1 and rows[0].feature == "chat"
    assert client.closed


async def test_auth_error_marks_config_invalid_and_records(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    client = BlockingClient(LlmAuthError("401"))
    with pytest.raises(LlmAuthError):
        async with metered_client(db_session, Access(uid, client), "chat", settings) as c:  # type: ignore[arg-type]
            await c.complete(REQ)
    cfg = (await db_session.scalars(select(UserAiProviderConfig))).one()
    await db_session.refresh(cfg)
    assert cfg.status == "invalid" and client.closed
    assert len((await db_session.scalars(select(AiUsage))).all()) == 1


async def test_limit_is_checked_before_the_client_is_built(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings
) -> None:
    from rumbo.ai_settings.errors import AiDailyLimitReached

    uid = await _user_id(db_session, make_actor, fake_factory)
    await service.record_usage(db_session, uid, "chat", "anthropic", "m", Usage())
    limited = Settings(**{**settings.model_dump(), "ai_daily_limit_chat": 1})

    class Boom(Access):
        def client(self) -> LlmClient:
            raise AssertionError("client built despite the limit")

    with pytest.raises(AiDailyLimitReached):
        async with metered_client(db_session, Boom(uid, BlockingClient()), "chat", limited):  # type: ignore[arg-type]
            pass


@pytest.mark.parametrize("passed_in", [False, True])
async def test_failing_client_construction_releases_the_reservation(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings, passed_in
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)

    class Broken(Access):
        def client(self) -> LlmClient:
            raise RuntimeError("cannot decrypt")

    access = Broken(uid, BlockingClient())
    kwargs = {}
    if passed_in:
        kwargs = {
            "check_limit": False,
            "reservation": await service.reserve_usage(
                db_session, uid, "chat", "anthropic", "m", settings
            ),
        }
    with pytest.raises(RuntimeError):
        async with metered_client(db_session, access, "chat", settings, **kwargs):  # type: ignore[arg-type]
            pass
    assert (await db_session.scalars(select(AiUsage))).all() == []


class SearchClient(LlmClient):
    provider = "anthropic"

    @property
    def supports_web_search(self) -> bool:
        return True

    async def complete(self, request: LlmRequest) -> LlmResponse:
        return LlmResponse(
            content=[],
            stop_reason="end_turn",
            usage=Usage(input_tokens=3, output_tokens=2, web_searches=2),
            model="m",
        )

    def stream(self, request):  # type: ignore[no-untyped-def]
        raise NotImplementedError

    async def check_connection(self) -> None:
        return None

    async def aclose(self) -> None:
        return None


async def test_web_searches_are_stored_in_usage_and_support_is_forwarded(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    async with metered_client(db_session, Access(uid, SearchClient()), "chat", settings) as c:  # type: ignore[arg-type]
        assert c.supports_web_search is True
        await c.complete(REQ)
        await c.complete(REQ)
    row = (await db_session.scalars(select(AiUsage))).one()
    assert row.web_searches == 4


class FailingSearchClient(SearchClient):
    """Search client whose complete()/stream() raises ``error`` once per call."""

    def __init__(self, error: Exception) -> None:
        self.error = error

    async def complete(self, request: LlmRequest) -> LlmResponse:
        raise self.error

    def stream(self, request):  # type: ignore[no-untyped-def]
        return self._stream()

    async def _stream(self):  # type: ignore[no-untyped-def]
        raise self.error
        yield  # pragma: no cover


SEARCH_REQ = LlmRequest(system="s", messages=[], web_search=True, web_search_max_uses=3)


@pytest.mark.parametrize("via_stream", [False, True])
@pytest.mark.parametrize("error_cls", [LlmRefusalError, LlmTruncatedError, LlmOutputError])
async def test_failed_web_search_call_records_the_provider_count_from_the_error(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings, error_cls, via_stream
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    error = error_cls("x", usage=Usage(input_tokens=7, output_tokens=5, web_searches=2))
    async with metered_client(
        db_session,
        Access(uid, FailingSearchClient(error)),
        "chat",
        settings,  # type: ignore[arg-type]
    ) as c:
        with pytest.raises(error_cls):
            if via_stream:
                async for _ in c.stream(SEARCH_REQ):
                    pass
            else:
                await c.complete(SEARCH_REQ)
    row = (await db_session.scalars(select(AiUsage))).one()
    assert (row.web_searches, row.input_tokens, row.output_tokens) == (2, 7, 5)


@pytest.mark.parametrize("via_stream", [False, True])
async def test_failed_web_search_call_without_a_count_records_max_uses(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings, via_stream
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    async with metered_client(
        db_session,
        Access(uid, FailingSearchClient(LlmTruncatedError("x"))),
        "chat",
        settings,  # type: ignore[arg-type]
    ) as c:
        with pytest.raises(LlmTruncatedError):
            if via_stream:
                async for _ in c.stream(SEARCH_REQ):
                    pass
            else:
                await c.complete(SEARCH_REQ)
    assert (await db_session.scalars(select(AiUsage))).one().web_searches == 3


@pytest.mark.parametrize(
    "error", [LlmRequestError("rejected"), LlmConnectionError("down"), LlmRateLimitError("429")]
)
async def test_web_search_call_failing_before_the_provider_ran_records_none(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings, error
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    async with metered_client(
        db_session,
        Access(uid, FailingSearchClient(error)),
        "chat",
        settings,  # type: ignore[arg-type]
    ) as c:
        with pytest.raises(type(error)):
            await c.complete(SEARCH_REQ)
    assert (await db_session.scalars(select(AiUsage))).one().web_searches == 0


async def test_failed_call_without_web_search_records_no_searches(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    async with metered_client(
        db_session,
        Access(uid, FailingSearchClient(LlmTruncatedError("x"))),
        "chat",
        settings,  # type: ignore[arg-type]
    ) as c:
        with pytest.raises(LlmTruncatedError):
            await c.complete(REQ)
    assert (await db_session.scalars(select(AiUsage))).one().web_searches == 0


async def test_failed_attempt_and_its_retry_are_each_counted_once(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)

    class Flaky(SearchClient):
        n = 0

        async def complete(self, request: LlmRequest) -> LlmResponse:
            self.n += 1
            if self.n == 1:
                raise LlmOutputError("x", usage=Usage(web_searches=1))
            return await super().complete(request)

    async with metered_client(db_session, Access(uid, Flaky()), "chat", settings) as c:  # type: ignore[arg-type]
        with pytest.raises(LlmOutputError):
            await c.complete(SEARCH_REQ)
        await c.complete(SEARCH_REQ)
    assert (await db_session.scalars(select(AiUsage))).one().web_searches == 3


async def test_check_limit_with_a_reservation_is_rejected(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    reservation = await service.reserve_usage(db_session, uid, "chat", "anthropic", "m", settings)
    with pytest.raises(ValueError, match="reservation"):
        async with metered_client(
            db_session,
            Access(uid, BlockingClient()),  # type: ignore[arg-type]
            "chat",
            settings,
            reservation=reservation,
        ):
            pass
    # the passed reservation was not replaced by a second one
    assert len((await db_session.scalars(select(AiUsage))).all()) == 1


@pytest.mark.parametrize("via_stream", [False, True])
@pytest.mark.parametrize("error_cls", [LlmConnectionError, LlmProviderError])
async def test_stream_broken_after_partial_usage_books_that_usage(  # type: ignore[no-untyped-def]
    db_session, make_actor, fake_factory, settings, error_cls, via_stream
) -> None:
    uid = await _user_id(db_session, make_actor, fake_factory)
    error = error_cls("x", usage=Usage(input_tokens=4, output_tokens=2, web_searches=1))
    async with metered_client(
        db_session,
        Access(uid, FailingSearchClient(error)),
        "chat",
        settings,  # type: ignore[arg-type]
    ) as c:
        with pytest.raises(error_cls):
            if via_stream:
                async for _ in c.stream(SEARCH_REQ):
                    pass
            else:
                await c.complete(SEARCH_REQ)
    row = (await db_session.scalars(select(AiUsage))).one()
    assert (row.input_tokens, row.output_tokens, row.web_searches) == (4, 2, 1)
