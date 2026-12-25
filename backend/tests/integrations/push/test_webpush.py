import asyncio
import base64
import json
import logging

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from py_vapid import Vapid, Vapid02

from rumbo.config import Settings
from rumbo.integrations.push import webpush as webpush_module
from rumbo.integrations.push.base import PushResult, PushSubscription
from rumbo.integrations.push.webpush import WebPushSender, get_push_sender

ENDPOINT = "https://push.example.com/send/SECRET-TOKEN-123"


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _vapid_keys() -> tuple[str, str]:
    v = Vapid()
    v.generate_keys()
    pub = v.public_key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    priv = v.private_key.private_numbers().private_value.to_bytes(32, "big")
    return _b64(pub), _b64(priv)


def _subscription(endpoint: str = ENDPOINT) -> PushSubscription:
    key = ec.generate_private_key(ec.SECP256R1())
    p256dh = key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    return PushSubscription(endpoint=endpoint, p256dh=_b64(p256dh), auth=_b64(b"0123456789abcdef"))


async def _public_resolver(host: str, port: int) -> list[str]:
    return ["93.184.216.34"]


def _sender(handler) -> WebPushSender:
    pub, priv = _vapid_keys()
    return WebPushSender(
        public_key=pub,
        private_key=priv,
        subject="mailto:admin@example.com",
        resolver=_public_resolver,
        inner=httpx.MockTransport(handler),
    )


@pytest.mark.asyncio
async def test_201_is_ok_and_request_is_encrypted_with_vapid() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201)

    sender = _sender(handler)
    result = await sender.send(_subscription(), {"title": "Hi", "body": "plain text"})
    assert result is PushResult.OK
    req = seen[0]
    assert req.headers["content-encoding"] == "aes128gcm"
    auth = req.headers["authorization"]
    assert auth.startswith("vapid t=")
    token_part, key_part = auth[len("vapid t=") :].split(",k=")
    assert key_part == sender.public_key
    assert Vapid02.verify(auth)
    segments = token_part.split(".")
    claims = json.loads(base64.urlsafe_b64decode(segments[1] + "=" * (-len(segments[1]) % 4)))
    assert claims["aud"] == "https://push.example.com"
    assert claims["sub"] == "mailto:admin@example.com"
    assert req.headers["ttl"]
    assert b"plain text" not in req.content
    assert req.url.host == "93.184.216.34"  # pinned
    assert req.headers["host"] == "push.example.com"
    await sender.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [404, 410])
async def test_404_and_410_are_gone(status: int) -> None:
    sender = _sender(lambda r: httpx.Response(status))
    assert await sender.send(_subscription(), {"a": 1}) is PushResult.GONE


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 429, 500, 503])
async def test_other_errors_are_failed(status: int) -> None:
    sender = _sender(lambda r: httpx.Response(status))
    assert await sender.send(_subscription(), {"a": 1}) is PushResult.FAILED


@pytest.mark.asyncio
async def test_timeout_is_failed() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("slow")

    assert await _sender(handler).send(_subscription(), {"a": 1}) is PushResult.FAILED


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "endpoint",
    [
        "http://push.example.com/x",
        "https://127.0.0.1/x",
        "https://10.0.0.5/x",
        "https://169.254.169.254/latest",
        "https://user:pw@push.example.com/x",
    ],
)
async def test_unsafe_endpoints_are_refused_without_request(endpoint: str) -> None:
    called: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        called.append(request)
        return httpx.Response(201)

    sender = _sender(handler)
    assert await sender.send(_subscription(endpoint), {"a": 1}) is PushResult.FAILED
    assert called == []


@pytest.mark.asyncio
async def test_private_resolution_is_refused_even_with_ai_allow_private(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("RUMBO_AI_ALLOW_PRIVATE_URLS", "true")
    from rumbo.config import get_settings

    get_settings.cache_clear()

    async def private(host: str, port: int) -> list[str]:
        return ["10.0.0.5"]

    pub, priv = _vapid_keys()
    sender = WebPushSender(
        public_key=pub,
        private_key=priv,
        subject="mailto:a@b.c",
        resolver=private,
        inner=httpx.MockTransport(lambda r: httpx.Response(201)),
    )
    try:
        assert await sender.send(_subscription(), {"a": 1}) is PushResult.FAILED
    finally:
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_oversized_payload_and_bad_keys_fail_cleanly() -> None:
    sender = _sender(lambda r: httpx.Response(201))
    assert await sender.send(_subscription(), {"x": "a" * 5000}) is PushResult.FAILED
    bad = PushSubscription(endpoint=ENDPOINT, p256dh="!!", auth="!!")
    assert await sender.send(bad, {"a": 1}) is PushResult.FAILED


@pytest.fixture
def httpx_logs_unsilenced(monkeypatch: pytest.MonkeyPatch):
    """Undo any import-time silencing by other modules, so only webpush.py's own counts."""
    import importlib

    from rumbo.integrations.push import webpush

    for name in ("httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.NOTSET)
    importlib.reload(webpush)  # re-runs its import-time logger setup
    return webpush


@pytest.mark.asyncio
async def test_httpx_request_log_does_not_leak_endpoint(
    caplog: pytest.LogCaptureFixture, httpx_logs_unsilenced
) -> None:
    caplog.set_level(logging.INFO)
    sender = httpx_logs_unsilenced.WebPushSender(
        public_key="x",
        private_key=_vapid_keys()[1],
        subject="mailto:a@b.c",
        resolver=_public_resolver,
        inner=httpx.MockTransport(lambda r: httpx.Response(201)),
    )
    await sender.send(_subscription(), {"a": 1})
    assert "SECRET-TOKEN-123" not in caplog.text


@pytest.mark.asyncio
async def test_invalid_subject_is_failed_not_raised(caplog: pytest.LogCaptureFixture) -> None:
    pub, priv = _vapid_keys()
    sender = WebPushSender(
        public_key=pub,
        private_key=priv,
        subject="not-a-url",
        resolver=_public_resolver,
        inner=httpx.MockTransport(lambda r: httpx.Response(201)),
    )
    assert await sender.send(_subscription(), {"a": 1}) is PushResult.FAILED
    assert "SECRET-TOKEN-123" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", [b"\x04" + b"a" * 20, b"\x04" + b"a" * 64, b"\x04" + b"a" * 100])
async def test_malformed_p256dh_is_failed_not_raised(raw: bytes) -> None:
    sub = PushSubscription(endpoint=ENDPOINT, p256dh=_b64(raw), auth=_b64(b"0123456789abcdef"))
    assert await _sender(lambda r: httpx.Response(201)).send(sub, {"a": 1}) is PushResult.FAILED


@pytest.mark.asyncio
async def test_ece_error_from_encryption_is_failed_not_raised(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from http_ece import ECEException

    def boom(self, data, content_encoding="aes128gcm"):  # noqa: ANN001, ANN202
        raise ECEException("bad")

    monkeypatch.setattr("pywebpush.WebPusher.encode", boom)
    sender = _sender(lambda r: httpx.Response(201))
    assert await sender.send(_subscription(), {"a": 1}) is PushResult.FAILED


def test_get_push_sender_invalid_private_key_is_not_configured(
    caplog: pytest.LogCaptureFixture,
) -> None:
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        RUMBO_VAPID_PUBLIC_KEY="pub",
        RUMBO_VAPID_PRIVATE_KEY="zq9-not-a-key",
        RUMBO_VAPID_SUBJECT="mailto:a@b.c",
    )
    assert get_push_sender(settings) is None
    assert "zq9-not-a-key" not in caplog.text
    assert "invalid" in caplog.text.lower()


@pytest.mark.asyncio
async def test_logs_contain_only_host(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    pub, priv = _vapid_keys()
    sub = _subscription()
    for status in (201, 410, 500):
        await _sender(lambda r, s=status: httpx.Response(s)).send(sub, {"a": 1})
    await _sender(lambda r: httpx.Response(201)).send(
        _subscription("http://push.example.com/send/SECRET-TOKEN-123"), {"a": 1}
    )
    text = caplog.text
    assert "SECRET-TOKEN-123" not in text
    for secret in (sub.p256dh, sub.auth, priv):
        assert secret not in text
    assert "push.example.com" in text


def test_get_push_sender_none_when_not_configured() -> None:
    assert get_push_sender(Settings(_env_file=None)) is None  # type: ignore[call-arg]
    partial = Settings(_env_file=None, RUMBO_VAPID_PUBLIC_KEY="pub")  # type: ignore[call-arg]
    assert get_push_sender(partial) is None


def test_get_push_sender_configured_exposes_public_key() -> None:
    pub, priv = _vapid_keys()
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        RUMBO_VAPID_PUBLIC_KEY=pub,
        RUMBO_VAPID_PRIVATE_KEY=priv,
        RUMBO_VAPID_SUBJECT="mailto:a@b.c",
    )
    sender = get_push_sender(settings)
    assert sender is not None
    assert sender.public_key == pub


# --- a hostile or broken endpoint cannot hold up delivery, and only the status counts ---

_LIMIT = 0.2  # the sender's total time limit in these tests
_GUARD = 3.0  # fails a test instead of hanging when the limit does not work


class _Drip(httpx.AsyncByteStream):
    """An answer body that never ends, one byte at a time."""

    async def __aiter__(self):
        while True:
            yield b"x"
            await asyncio.sleep(0.02)


@pytest.fixture
def short_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(webpush_module, "_TOTAL_TIMEOUT", _LIMIT, raising=False)


def test_client_has_tight_answer_limits() -> None:
    pub, priv = _vapid_keys()
    sender = WebPushSender(public_key=pub, private_key=priv, subject="mailto:a@b.c")
    transport = sender._client._transport
    assert transport.max_response_bytes <= 8 * 1024
    assert transport._total_timeout <= 15


@pytest.mark.asyncio
async def test_slow_endpoint_fails_within_the_limit_and_the_next_one_is_served(
    short_limit: None,
) -> None:
    async def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/slow":
            await asyncio.sleep(3600)  # the answer's headers never complete
        return httpx.Response(201)

    sender = _sender(handler)
    async with asyncio.timeout(_GUARD):
        slow = await sender.send(_subscription("https://push.example.com/slow"), {"a": 1})
        following = await sender.send(_subscription(), {"a": 1})
    assert slow is PushResult.FAILED
    assert following is PushResult.OK


@pytest.mark.asyncio
async def test_slow_name_lookup_counts_against_the_total_limit(short_limit: None) -> None:
    async def never(host: str, port: int) -> list[str]:
        await asyncio.sleep(3600)
        return ["93.184.216.34"]

    pub, priv = _vapid_keys()
    sender = WebPushSender(
        public_key=pub,
        private_key=priv,
        subject="mailto:a@b.c",
        resolver=never,
        inner=httpx.MockTransport(lambda r: httpx.Response(201)),
    )
    async with asyncio.timeout(_GUARD):
        assert await sender.send(_subscription(), {"a": 1}) is PushResult.FAILED


@pytest.mark.asyncio
async def test_name_lookups_and_answer_share_one_total_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(webpush_module, "_TOTAL_TIMEOUT", 0.5, raising=False)

    async def slow_resolver(host: str, port: int) -> list[str]:
        await asyncio.sleep(0.3)  # twice per send: the check and the transport
        return ["93.184.216.34"]

    pub, priv = _vapid_keys()
    sender = WebPushSender(
        public_key=pub,
        private_key=priv,
        subject="mailto:a@b.c",
        resolver=slow_resolver,
        inner=httpx.MockTransport(lambda r: httpx.Response(201)),
    )
    assert await sender.send(_subscription(), {"a": 1}) is PushResult.FAILED


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "expected"),
    [(201, PushResult.OK), (410, PushResult.GONE), (500, PushResult.FAILED)],
)
async def test_the_status_decides_whatever_the_size_of_the_answer_body(
    status: int, expected: PushResult
) -> None:
    sender = _sender(lambda r: httpx.Response(status, content=b"x" * 100_000))
    assert await sender.send(_subscription(), {"a": 1}) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize(("status", "expected"), [(201, PushResult.OK), (410, PushResult.GONE)])
async def test_a_dripping_answer_body_is_not_waited_for(status: int, expected: PushResult) -> None:
    sender = _sender(lambda r: httpx.Response(status, stream=_Drip()))
    async with asyncio.timeout(_GUARD):
        assert await sender.send(_subscription(), {"a": 1}) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("ttl", "expected"), [(None, "86400"), (1800, "1800"), (-5, "0"), (10**9, "86400")]
)
async def test_ttl_header_follows_the_expiry_and_is_never_negative(
    ttl: int | None, expected: str
) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201)

    sender = _sender(handler)
    assert await sender.send(_subscription(), {"a": 1}, ttl=ttl) is PushResult.OK
    assert seen[0].headers["ttl"] == expected
    await sender.aclose()
