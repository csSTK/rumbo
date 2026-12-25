import base64
import json
import logging

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from rumbo.config import Settings
from rumbo.integrations.push import get_native_senders
from rumbo.integrations.push.apns import ApnsSender
from rumbo.integrations.push.base import PushResult

DEVICE = "aabbccddeeff0011" * 4
_KEY = ec.generate_private_key(ec.SECP256R1())
P8 = _KEY.private_bytes(
    serialization.Encoding.PEM,
    serialization.PrivateFormat.PKCS8,
    serialization.NoEncryption(),
).decode()


def _unb64(part: str) -> bytes:
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def _sender(handler, environment: str = "production") -> ApnsSender:
    return ApnsSender(
        key_id="KEYID12345",
        team_id="TEAMID1234",
        key_p8=P8,
        bundle_id="app.rumbo.test",
        environment=environment,
        client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )


async def _send(sender: ApnsSender) -> PushResult:
    return await sender.send(DEVICE, "Title", "Body", "/trips/1", "tag-1")


def _responder(status: int = 200, body: dict | None = None):
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(status, json=body or {})

    handler.seen = seen  # type: ignore[attr-defined]
    return handler


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("environment", "host"),
    [("production", "api.push.apple.com"), ("sandbox", "api.sandbox.push.apple.com")],
)
async def test_posts_to_environment_host_with_topic_and_payload(environment, host) -> None:
    handler = _responder()
    assert await _send(_sender(handler, environment)) is PushResult.OK
    request = handler.seen[0]
    assert request.url.host == host
    assert request.url.path == f"/3/device/{DEVICE}"
    assert request.headers["apns-topic"] == "app.rumbo.test"
    assert request.headers["apns-push-type"] == "alert"
    payload = json.loads(request.content)
    assert payload == {"aps": {"alert": {"title": "Title", "body": "Body"}}, "url": "/trips/1"}


@pytest.mark.asyncio
async def test_provider_jwt_is_es256_with_kid_and_iss_and_reused() -> None:
    handler = _responder()
    sender = _sender(handler)
    await _send(sender)
    await _send(sender)
    auths = [r.headers["authorization"] for r in handler.seen]
    assert auths[0] == auths[1]
    head, claims, sig = auths[0].removeprefix("bearer ").split(".")
    assert json.loads(_unb64(head)) == {"alg": "ES256", "kid": "KEYID12345"}
    assert json.loads(_unb64(claims))["iss"] == "TEAMID1234"
    raw = _unb64(sig)
    assert len(raw) == 64
    der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    _KEY.public_key().verify(der, f"{head}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))


@pytest.mark.asyncio
async def test_jwt_is_renewed_after_fifty_minutes(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = [1_800_000_000.0]
    monkeypatch.setattr("rumbo.integrations.push.apns.time.time", lambda: clock[0])
    handler = _responder()
    sender = _sender(handler)
    await _send(sender)
    clock[0] += 49 * 60
    await _send(sender)
    clock[0] += 2 * 60
    await _send(sender)
    auths = [r.headers["authorization"] for r in handler.seen]
    assert auths[0] == auths[1]
    assert auths[2] != auths[1]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (410, {"reason": "ExpiredToken"}, PushResult.GONE),
        (400, {"reason": "Unregistered"}, PushResult.GONE),
        (400, {"reason": "BadDeviceToken"}, PushResult.FAILED),
        (403, {"reason": "InvalidProviderToken"}, PushResult.FAILED),
        (401, {}, PushResult.FAILED),
        (500, {"reason": "InternalServerError"}, PushResult.FAILED),
        (503, {}, PushResult.FAILED),
    ],
)
async def test_result_mapping(status, body, expected) -> None:
    assert await _send(_sender(_responder(status, body))) is expected


@pytest.mark.asyncio
async def test_timeout_is_failed_not_raised() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow")

    assert await _send(_sender(handler)) is PushResult.FAILED


@pytest.mark.asyncio
async def test_logs_hold_no_secrets(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    sender = _sender(_responder())
    await _send(sender)
    jwt = sender._jwt
    await _send(_sender(_responder(410, {"reason": "Unregistered"})))
    await _send(_sender(_responder(400, {"reason": "BadDeviceToken"})))
    assert any(r.levelno == logging.WARNING for r in caplog.records)  # positive control
    for secret in (DEVICE, jwt, P8.splitlines()[1], "BEGIN PRIVATE KEY"):
        assert secret not in caplog.text


def _settings(**kw) -> Settings:
    return Settings(_env_file=None, **kw)  # type: ignore[call-arg]


def test_get_native_senders_none_without_config() -> None:
    assert get_native_senders(_settings()) == {}


def test_get_native_senders_complete_apns_is_ios_only_and_repr_hides_key() -> None:
    settings = _settings(
        APNS_KEY_ID="K", APNS_TEAM_ID="T", APNS_KEY_P8=P8.replace("\n", "\\n"), APNS_BUNDLE_ID="b"
    )
    assert set(get_native_senders(settings)) == {"ios"}
    assert P8.splitlines()[1] not in repr(settings)


def test_get_native_senders_partial_apns_is_off_with_one_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    assert get_native_senders(_settings(APNS_KEY_ID="K", APNS_TEAM_ID="T")) == {}
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1


def test_get_native_senders_bad_apns_key_is_off_with_one_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    settings = _settings(
        APNS_KEY_ID="K", APNS_TEAM_ID="T", APNS_KEY_P8="garbage-key", APNS_BUNDLE_ID="b"
    )
    assert get_native_senders(settings) == {}
    assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
    assert "garbage-key" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("token", ["../x", "a/b", "a?b", "ab\ncd", "a" * 63, "g" * 64, ""])
async def test_malformed_device_token_makes_no_request(token, caplog) -> None:
    handler = _responder()
    assert await _sender(handler).send(token, "T", "B", "/", "t") is PushResult.FAILED
    assert handler.seen == []
    assert any(r.levelno == logging.WARNING for r in caplog.records)
    assert token not in caplog.text or token == ""


@pytest.mark.asyncio
async def test_collapse_id_is_cut_on_utf8_bytes() -> None:
    handler = _responder()
    await _sender(handler).send(DEVICE, "T", "B", "/", "é" * 40)
    collapse = (
        handler.seen[0]
        .headers.raw[[k for k, _ in handler.seen[0].headers.raw].index(b"apns-collapse-id")][1]
        .decode()
    )
    assert len(collapse.encode()) <= 64
    assert collapse == "é" * 32


@pytest.mark.asyncio
async def test_expiration_header_is_absolute_and_never_in_the_past(monkeypatch) -> None:
    monkeypatch.setattr("rumbo.integrations.push.apns.time.time", lambda: 1_000_000.0)
    handler = _responder()
    sender = _sender(handler)
    await sender.send(DEVICE, "T", "B", "/x", "tag-1", ttl=600)
    await sender.send(DEVICE, "T", "B", "/x", "tag-1", ttl=-9)
    await sender.send(DEVICE, "T", "B", "/x", "tag-1")
    assert handler.seen[0].headers["apns-expiration"] == "1000600"
    assert handler.seen[1].headers["apns-expiration"] == "0"
    assert "apns-expiration" not in handler.seen[2].headers
    await sender.aclose()
