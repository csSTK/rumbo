import httpx
import pytest


@pytest.fixture(autouse=True)
def no_real_calendar(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test reaches Google: a request that leaves through a real transport to a Google host
    fails the test (AssertionError is not an httpx error, so adapters do not swallow it). Tests
    inject an `httpx.MockTransport`."""
    original = httpx.AsyncHTTPTransport.handle_async_request

    async def guarded(self, request):  # type: ignore[no-untyped-def]
        host = request.url.host
        if host == "googleapis.com" or host.endswith((".googleapis.com", ".google.com")):
            raise AssertionError(f"test reached a real Google endpoint: {host}")
        return await original(self, request)

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", guarded)
