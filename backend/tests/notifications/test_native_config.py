import asyncio
import logging

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from rumbo.config import Settings, get_settings
from rumbo.integrations import push
from rumbo.integrations.push.apns import ApnsSender

_KEY = ec.generate_private_key(ec.SECP256R1())
P8 = _KEY.private_bytes(
    serialization.Encoding.PEM,
    serialization.PrivateFormat.PKCS8,
    serialization.NoEncryption(),
).decode()


@pytest.fixture(autouse=True)
def _clean_push_state(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(push, "_configured_cache", {}, raising=False)
    monkeypatch.setattr(push, "_warned", set(), raising=False)


def _settings(**kw: str) -> Settings:
    return Settings(_env_file=None, RUMBO_SECRET_KEY="x" * 40, **kw)  # type: ignore[call-arg]


async def _flags(actor, settings: Settings) -> dict[str, bool]:  # type: ignore[no-untyped-def]
    actor.app.dependency_overrides[get_settings] = lambda: settings
    return (await actor.get("/api/push/public-key")).json()["native"]


async def test_public_key_builds_no_sender_per_request(make_actor, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    built: list[int] = []

    class Counting(ApnsSender):
        def __init__(self, **kw) -> None:  # type: ignore[no-untyped-def]
            built.append(1)
            super().__init__(**kw)

    monkeypatch.setattr(push, "ApnsSender", Counting)
    settings = _settings(
        APNS_KEY_ID="K-build", APNS_TEAM_ID="T", APNS_KEY_P8=P8.replace("\n", "\\n"),
        APNS_BUNDLE_ID="b",
    )  # fmt: skip
    a = await make_actor("a@example.com")
    for _ in range(3):
        assert await _flags(a, settings) == {"android": False, "ios": True}
    assert len(built) == 1


async def test_partial_config_warning_is_logged_once(make_actor, caplog) -> None:  # type: ignore[no-untyped-def]
    settings = _settings(APNS_KEY_ID="K-partial", APNS_TEAM_ID="T")
    a = await make_actor("a@example.com")
    with caplog.at_level(logging.WARNING):
        for _ in range(3):
            assert await _flags(a, settings) == {"android": False, "ios": False}
    assert len([r for r in caplog.records if "APNS_* settings" in r.getMessage()]) == 1


async def test_unparseable_key_is_not_reported_configured(make_actor, caplog) -> None:  # type: ignore[no-untyped-def]
    settings = _settings(
        APNS_KEY_ID="K-bad", APNS_TEAM_ID="T", APNS_KEY_P8="garbage-key", APNS_BUNDLE_ID="b"
    )
    a = await make_actor("a@example.com")
    assert await _flags(a, settings) == {"android": False, "ios": False}
    assert "garbage-key" not in caplog.text


async def test_changed_settings_are_not_served_from_a_stale_cache(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    good = _settings(
        APNS_KEY_ID="K-chg", APNS_TEAM_ID="T", APNS_KEY_P8=P8.replace("\n", "\\n"),
        APNS_BUNDLE_ID="b",
    )  # fmt: skip
    assert (await _flags(a, good))["ios"] is True
    assert (await _flags(a, _settings()))["ios"] is False
    assert (await _flags(a, good))["ios"] is True


async def test_native_configured_matches_get_native_senders() -> None:
    cases = [
        _settings(),
        _settings(APNS_KEY_ID="K-eq", APNS_TEAM_ID="T"),
        _settings(APNS_KEY_ID="K-eq", APNS_TEAM_ID="T", APNS_KEY_P8="bad", APNS_BUNDLE_ID="b"),
        _settings(
            APNS_KEY_ID="K-eq",
            APNS_TEAM_ID="T",
            APNS_KEY_P8=P8.replace("\n", "\\n"),
            APNS_BUNDLE_ID="b",
        ),  # fmt: skip
        _settings(FCM_SERVICE_ACCOUNT_JSON="{nope"),
    ]
    for settings in cases:
        senders = push.get_native_senders(settings)
        expected = {"android": "android" in senders, "ios": "ios" in senders}
        for sender in senders.values():
            await sender.aclose()
        assert await push.native_configured(settings) == expected


async def test_concurrent_first_calls_build_once(monkeypatch) -> None:  # type: ignore[no-untyped-def]
    built: list[int] = []

    class Counting(ApnsSender):
        def __init__(self, **kw) -> None:  # type: ignore[no-untyped-def]
            built.append(1)
            super().__init__(**kw)

    monkeypatch.setattr(push, "ApnsSender", Counting)
    settings = _settings(
        APNS_KEY_ID="K-conc", APNS_TEAM_ID="T", APNS_KEY_P8=P8.replace("\n", "\\n"),
        APNS_BUNDLE_ID="b",
    )  # fmt: skip
    results = await asyncio.gather(*(push.native_configured(settings) for _ in range(5)))
    assert all(r == {"android": False, "ios": True} for r in results)
    assert len(built) == 1


def test_repeated_get_native_senders_warns_once_per_config(caplog) -> None:  # type: ignore[no-untyped-def]
    def warnings() -> int:
        return len([r for r in caplog.records if r.levelno == logging.WARNING])

    partial = _settings(APNS_KEY_ID="K-w1", APNS_TEAM_ID="T")
    for _ in range(3):
        assert push.get_native_senders(partial) == {}
    assert warnings() == 1
    other = _settings(APNS_KEY_ID="K-w2", APNS_TEAM_ID="T")
    push.get_native_senders(other)
    assert warnings() == 2
    bad_fcm = _settings(FCM_SERVICE_ACCOUNT_JSON="{not json")
    for _ in range(3):
        push.get_native_senders(bad_fcm)
    assert warnings() == 3
    assert "not json" not in caplog.text
