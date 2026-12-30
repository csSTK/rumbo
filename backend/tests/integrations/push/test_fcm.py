import base64
import json
import logging

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from rumbo.config import Settings
from rumbo.integrations.push import get_native_senders
from rumbo.integrations.push.base import PushResult
from rumbo.integrations.push.fcm import SEND_URL, TOKEN_URL, FcmSender

DEVICE = "DEVICE-TOKEN-SECRET-abc123"
ACCESS = "ya29.ACCESS-TOKEN-SECRET"
_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PEM = _KEY.private_bytes(
    serialization.Encoding.PEM,
    serialization.PrivateFormat.PKCS8,
    serialization.NoEncryption(),
).decode()


def _unb64(part: str) -> bytes:
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


class _Fake:
    def __init__(self, send_status: int = 200, send_json: dict | None = None, expires_in=3600):
        self.requests: list[httpx.Request] = []
        self.send_status = send_status
        self.send_json = send_json or {"name": "projects/p/messages/1"}
        self.expires_in = expires_in
        self.token_calls = 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if str(request.url) == TOKEN_URL:
            self.token_calls += 1
            return httpx.Response(200, json={"access_token": ACCESS, "expires_in": self.expires_in})
        return httpx.Response(self.send_status, json=self.send_json)


def _sender(fake) -> FcmSender:
    return FcmSender(
        project_id="my-proj",
        client_email="svc@my-proj.iam.gserviceaccount.com",
        private_key_pem=PEM,
        client=httpx.AsyncClient(transport=httpx.MockTransport(fake)),
    )


async def _send(sender: FcmSender) -> PushResult:
    return await sender.send(DEVICE, "Title", "Body", "/trips/1", "tag-1")


@pytest.mark.asyncio
async def test_posts_v1_message_with_bearer_and_reuses_token() -> None:
    fake = _Fake()
    sender = _sender(fake)
    assert await _send(sender) is PushResult.OK
    assert await _send(sender) is PushResult.OK
    assert fake.token_calls == 1
    sends = [r for r in fake.requests if str(r.url) != TOKEN_URL]
    assert len(sends) == 2
    assert str(sends[0].url) == SEND_URL.format(project="my-proj")
    assert sends[0].headers["authorization"] == f"Bearer {ACCESS}"
    message = json.loads(sends[0].content)["message"]
    assert message["token"] == DEVICE
    assert message["notification"] == {"title": "Title", "body": "Body"}
    assert message["data"] == {"url": "/trips/1"}
    assert message["android"]["collapse_key"] == "tag-1"


@pytest.mark.asyncio
async def test_token_assertion_is_rs256_signed_by_the_service_account() -> None:
    fake = _Fake()
    await _send(_sender(fake))
    form = dict(x.split("=") for x in fake.requests[0].content.decode().split("&"))
    head, claims, sig = form["assertion"].split(".")
    assert json.loads(_unb64(head)) == {"alg": "RS256", "typ": "JWT"}
    parsed = json.loads(_unb64(claims))
    assert parsed["iss"] == "svc@my-proj.iam.gserviceaccount.com"
    assert parsed["aud"] == TOKEN_URL
    _KEY.public_key().verify(
        _unb64(sig), f"{head}.{claims}".encode(), padding.PKCS1v15(), hashes.SHA256()
    )


@pytest.mark.asyncio
async def test_token_is_fetched_again_when_near_expiry() -> None:
    fake = _Fake(expires_in=60)  # inside the refresh margin
    sender = _sender(fake)
    await _send(sender)
    await _send(sender)
    assert fake.token_calls == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (404, {"error": {"status": "NOT_FOUND"}}, PushResult.FAILED),
        (404, {}, PushResult.FAILED),
        (
            404,
            {"error": {"status": "NOT_FOUND", "details": [{"errorCode": "UNREGISTERED"}]}},
            PushResult.GONE,
        ),
        (
            400,
            {"error": {"status": "NOT_FOUND", "details": [{"errorCode": "UNREGISTERED"}]}},
            PushResult.GONE,
        ),
        (400, {"error": {"status": "INVALID_ARGUMENT"}}, PushResult.FAILED),
        (401, {}, PushResult.FAILED),
        (403, {}, PushResult.FAILED),
        (500, {}, PushResult.FAILED),
    ],
)
async def test_result_mapping(status, body, expected) -> None:
    assert await _send(_sender(_Fake(send_status=status, send_json=body))) is expected


@pytest.mark.asyncio
async def test_404_without_unregistered_keeps_token_and_warns(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO)
    fake = _Fake(send_status=404, send_json={"error": {"status": "NOT_FOUND"}})
    assert await _send(_sender(fake)) is PushResult.FAILED
    assert any(
        r.levelno == logging.WARNING and "status=404" in r.getMessage() for r in caplog.records
    )
    assert DEVICE not in caplog.text


@pytest.mark.asyncio
async def test_timeout_and_token_failure_are_failed_not_raised() -> None:
    def timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("slow")

    assert await _send(_sender(timeout)) is PushResult.FAILED

    def refused(request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"error": "invalid_grant"})

    assert await _send(_sender(refused)) is PushResult.FAILED


@pytest.mark.asyncio
async def test_logs_hold_no_secrets(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    await _send(_sender(_Fake()))
    await _send(_sender(_Fake(send_status=404)))
    await _send(_sender(_Fake(send_status=500)))
    assert any(r.levelno == logging.WARNING for r in caplog.records)  # positive control
    text = caplog.text
    for secret in (DEVICE, ACCESS, "BEGIN PRIVATE KEY", PEM.splitlines()[1]):
        assert secret not in text


def _settings(**kw) -> Settings:
    return Settings(_env_file=None, **kw)  # type: ignore[call-arg]


def test_get_native_senders_fcm_only_and_repr_hides_secrets() -> None:
    account = json.dumps({"project_id": "p", "client_email": "a@b.c", "private_key": PEM})
    settings = _settings(FCM_SERVICE_ACCOUNT_JSON=account)
    assert set(get_native_senders(settings)) == {"android"}
    assert PEM.splitlines()[1] not in repr(settings)
    assert "client_email" not in repr(settings)


def test_get_native_senders_malformed_fcm_json_is_off_with_one_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    for bad in (
        "{not json",
        json.dumps({"project_id": "p"}),
        json.dumps({"project_id": "p", "client_email": "a@b.c", "private_key": "nope"}),
    ):
        caplog.clear()
        assert get_native_senders(_settings(FCM_SERVICE_ACCOUNT_JSON=bad)) == {}
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
        assert "nope" not in caplog.text and "not json" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(("ttl", "expected"), [(None, None), (900, "900s"), (-3, "0s")])
async def test_android_ttl_follows_the_expiry_and_is_never_negative(ttl, expected) -> None:
    fake = _Fake()
    sender = _sender(fake)
    assert await sender.send(DEVICE, "T", "B", "/x", "tag-1", ttl=ttl) is PushResult.OK
    android = json.loads(fake.requests[-1].content)["message"]["android"]
    assert android.get("ttl") == expected
    await sender.aclose()
