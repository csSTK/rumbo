import logging
import uuid
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, update

from rumbo.auth.models import User
from rumbo.calendar_sync.models import CalendarAccount, CalendarOAuthState, TripCalendarLink
from rumbo.common.auth import hash_token
from rumbo.common.crypto import get_cipher
from rumbo.integrations.calendar.base import AuthRevoked, CalendarUnavailable
from tests.calendar_sync.conftest import FakeProviders, use_providers

BASE = "/api/me/calendar-account"
CALDAV = {"url": "https://dav.example.com/caldav/", "username": "ann", "password": "app-pw-123"}


@pytest.fixture(autouse=True)
def _public_caldav_url(monkeypatch: pytest.MonkeyPatch) -> None:
    """Tests never resolve DNS: the URL check is replaced by one that keeps the https rule."""

    async def validate(url: str, **_: object) -> str:
        from rumbo.integrations.calendar.caldav import UnsafeCalendarUrl

        if not url.startswith("https://"):
            raise UnsafeCalendarUrl("no")
        return url.strip()

    monkeypatch.setattr("rumbo.calendar_sync.service.validate_caldav_url", validate)


async def _start(actor, providers: FakeProviders) -> str:  # type: ignore[no-untyped-def]
    use_providers(actor, providers)
    r = await actor.post(f"{BASE}/google/start")
    assert r.status_code == 200
    return parse_qs(urlsplit(r.json()["authorization_url"]).query)["state"][0]


async def _callback(actor, state: str, code: str = "the-code"):  # type: ignore[no-untyped-def]
    return await actor.client.get(
        f"{BASE}/google/callback", params={"code": code, "state": state}, follow_redirects=False
    )


async def _accounts(db) -> list[CalendarAccount]:  # type: ignore[no-untyped-def]
    return list((await db.scalars(select(CalendarAccount))).all())


async def test_google_connect_stores_encrypted_tokens_and_exposes_only_the_hint(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    state = await _start(ann, fake_providers)
    r = await _callback(ann, state)
    assert r.status_code == 303
    assert r.headers["location"] == "/settings/calendar?result=connected"
    [account] = await _accounts(db_session)
    assert account.provider == "google" and account.hint == "me@example.com"
    assert "refresh-secret" not in account.credentials_encrypted
    assert "refresh-secret" in get_cipher().decrypt(account.credentials_encrypted)
    # The code was exchanged with the verifier that start stored.
    assert fake_providers.oauth.exchanged[0][0] == "the-code"

    status = await ann.get(BASE)
    assert status.json() == {
        "provider": "google",
        "hint": "me@example.com",
        "status": "active",
        "providers_available": ["google", "caldav"],
    }
    assert "secret" not in status.text


async def test_status_without_account(make_actor, fake_providers) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    r = await ann.get(BASE)
    assert r.json() == {
        "provider": None,
        "hint": None,
        "status": None,
        "providers_available": ["google", "caldav"],
    }


async def test_wrong_state_is_400_and_stores_nothing(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    await _start(ann, fake_providers)
    r = await _callback(ann, "not-the-state")
    assert r.status_code == 400 and r.json()["code"] == "invalid_state"
    assert await _accounts(db_session) == []
    assert fake_providers.oauth.exchanged == []


async def test_replayed_state_is_400(make_actor, fake_providers, db_session) -> None:
    ann = await make_actor("ann@example.com")
    state = await _start(ann, fake_providers)
    assert (await _callback(ann, state)).status_code == 303
    await ann.delete(BASE)
    r = await _callback(ann, state)
    assert r.status_code == 400
    assert await _accounts(db_session) == []


async def test_expired_state_is_400(make_actor, fake_providers, db_session) -> None:
    ann = await make_actor("ann@example.com")
    state = await _start(ann, fake_providers)
    await db_session.execute(
        update(CalendarOAuthState).values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
    )
    await db_session.commit()
    r = await _callback(ann, state)
    assert r.status_code == 400
    assert await _accounts(db_session) == []


async def test_state_started_in_another_session_is_400_and_stays_unused(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    state = await _start(ann, fake_providers)
    await db_session.execute(update(CalendarOAuthState).values(session_hash=hash_token("other")))
    await db_session.commit()
    r = await _callback(ann, state)
    assert r.status_code == 400
    assert await _accounts(db_session) == []
    row = await db_session.scalar(select(CalendarOAuthState))
    assert row is not None and row.used_at is None


async def test_state_of_another_user_is_400(make_actor, fake_providers, db_session) -> None:
    ann = await make_actor("ann@example.com")
    bob = await make_actor("bob@example.com")
    state = await _start(ann, fake_providers)
    use_providers(bob, fake_providers)
    r = await _callback(bob, state)
    assert r.status_code == 400
    assert await _accounts(db_session) == []


async def test_missing_calendar_scope_stores_nothing(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    fake_providers.oauth.scope = "https://www.googleapis.com/auth/calendar.calendarlist.readonly"
    state = await _start(ann, fake_providers)
    r = await _callback(ann, state)
    assert r.status_code == 303
    assert r.headers["location"] == "/settings/calendar?result=scope_missing"
    assert await _accounts(db_session) == []


async def test_denied_consent_redirects_with_a_result_code(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    state = await _start(ann, fake_providers)
    r = await ann.client.get(
        f"{BASE}/google/callback",
        params={"error": "access_denied", "state": state},
        follow_redirects=False,
    )
    assert r.headers["location"] == "/settings/calendar?result=denied"
    assert await _accounts(db_session) == []


async def test_failed_code_exchange_redirects_with_failed(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    fake_providers.oauth.fail = True
    state = await _start(ann, fake_providers)
    r = await _callback(ann, state)
    assert r.headers["location"] == "/settings/calendar?result=failed"
    assert await _accounts(db_session) == []


async def test_google_start_while_connected_is_409(make_actor, fake_providers) -> None:
    ann = await make_actor("ann@example.com")
    assert (await _callback(ann, await _start(ann, fake_providers))).status_code == 303
    r = await ann.post(f"{BASE}/google/start")
    assert r.status_code == 409 and r.json()["code"] == "calendar_account_exists"


async def test_google_start_without_configuration_is_404_and_not_offered(make_actor) -> None:
    ann = await make_actor("ann@example.com")
    providers = FakeProviders(google=False)
    use_providers(ann, providers)
    assert (await ann.get(BASE)).json()["providers_available"] == ["caldav"]
    r = await ann.post(f"{BASE}/google/start")
    assert r.status_code == 404 and r.json()["code"] == "calendar_provider_unavailable"


async def test_caldav_connect_stores_encrypted_password_and_returns_hint_only(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    r = await ann.post(f"{BASE}/caldav", CALDAV)
    assert r.status_code == 201
    assert r.json()["hint"] == "ann@dav.example.com"
    assert "app-pw-123" not in r.text and "/caldav/" not in r.text
    [account] = await _accounts(db_session)
    assert account.caldav_url == CALDAV["url"]
    assert "app-pw-123" not in account.credentials_encrypted
    assert "app-pw-123" in get_cipher().decrypt(account.credentials_encrypted)
    assert fake_providers.calendar.closed


async def test_caldav_bad_credentials_store_nothing(make_actor, fake_providers, db_session) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    fake_providers.calendar.fail_next(AuthRevoked("no"))
    r = await ann.post(f"{BASE}/caldav", CALDAV)
    assert r.status_code == 400 and r.json()["code"] == "calendar_auth_failed"
    assert "app-pw-123" not in r.text
    assert await _accounts(db_session) == []


async def test_caldav_unreachable_server_is_502_and_stores_nothing(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    fake_providers.calendar.fail_next(CalendarUnavailable("down"))
    r = await ann.post(f"{BASE}/caldav", CALDAV)
    assert r.status_code == 502
    assert await _accounts(db_session) == []


@pytest.mark.parametrize("url", ["http://dav.example.com/", "ftp://x.example.com/"])
async def test_caldav_unsafe_url_is_rejected_before_any_request(
    make_actor, fake_providers, db_session, url: str
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    r = await ann.post(f"{BASE}/caldav", {**CALDAV, "url": url})
    assert r.status_code == 400 and r.json()["code"] == "invalid_calendar_url"
    assert fake_providers.caldav_calls == []
    assert await _accounts(db_session) == []


async def test_caldav_connect_with_private_address_is_rejected_by_the_real_check(
    make_actor, fake_providers, monkeypatch: pytest.MonkeyPatch
) -> None:
    from rumbo.integrations.calendar.caldav import validate_caldav_url

    monkeypatch.setattr("rumbo.calendar_sync.service.validate_caldav_url", validate_caldav_url)
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    r = await ann.post(f"{BASE}/caldav", {**CALDAV, "url": "https://127.0.0.1/dav/"})
    assert r.status_code == 400 and r.json()["code"] == "invalid_calendar_url"
    assert fake_providers.caldav_calls == []


async def test_second_connect_is_409(make_actor, fake_providers) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    assert (await ann.post(f"{BASE}/caldav", CALDAV)).status_code == 201
    r = await ann.post(f"{BASE}/caldav", CALDAV)
    assert r.status_code == 409 and r.json()["code"] == "calendar_account_exists"
    r = await ann.post(f"{BASE}/google/start")
    assert r.status_code == 409


async def _needs_reconnect(db) -> uuid.UUID:  # type: ignore[no-untyped-def]
    await db.execute(
        update(CalendarAccount).values(
            status="reconnect_needed", failure_count=3, next_allowed_at=datetime.now(UTC)
        )
    )
    await db.commit()
    [account] = await _accounts(db)
    return account.id


async def test_caldav_reconnect_renews_the_credentials_of_the_same_account(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    await ann.post(f"{BASE}/caldav", CALDAV)
    account_id = await _needs_reconnect(db_session)
    r = await ann.post(f"{BASE}/caldav", {**CALDAV, "password": "new-pw-456"})
    assert r.status_code == 201 and r.json()["status"] == "active"
    [account] = await _accounts(db_session)
    await db_session.refresh(account)
    assert account.id == account_id  # trip links and the event map stay attached
    assert account.failure_count == 0 and account.next_allowed_at is None
    assert "new-pw-456" in get_cipher().decrypt(account.credentials_encrypted)


async def test_google_reconnect_renews_the_credentials_of_the_same_account(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    await _callback(ann, await _start(ann, fake_providers))
    account_id = await _needs_reconnect(db_session)
    r = await _callback(ann, await _start(ann, fake_providers))
    assert r.headers["location"] == "/settings/calendar?result=connected"
    [account] = await _accounts(db_session)
    await db_session.refresh(account)
    assert account.id == account_id and account.status == "active"


async def test_reconnect_with_another_account_is_refused_and_changes_nothing(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    await ann.post(f"{BASE}/caldav", CALDAV)
    await _needs_reconnect(db_session)
    r = await ann.post(f"{BASE}/caldav", {**CALDAV, "username": "bob", "password": "new-pw-456"})
    assert r.status_code == 409 and r.json()["code"] == "calendar_account_exists"
    r = await ann.post(f"{BASE}/google/start")
    assert r.status_code == 409
    [account] = await _accounts(db_session)
    await db_session.refresh(account)
    assert account.status == "reconnect_needed"
    assert "app-pw-123" in get_cipher().decrypt(account.credentials_encrypted)


async def test_calendars_lists_only_the_callers_own_account(make_actor, fake_providers) -> None:
    ann = await make_actor("ann@example.com")
    bob = await make_actor("bob@example.com")
    use_providers(ann, fake_providers)
    use_providers(bob, fake_providers)
    assert (await ann.post(f"{BASE}/caldav", CALDAV)).status_code == 201
    r = await ann.get(f"{BASE}/calendars")
    assert r.status_code == 200
    assert r.json() == [
        {"id": "me@example.com", "name": "Me", "primary": True, "writable": True, "timezone": None}
    ]
    assert (await bob.get(BASE)).json()["provider"] is None
    r = await bob.get(f"{BASE}/calendars")
    assert r.status_code == 404 and r.json()["code"] == "no_calendar_account"


async def test_calendars_marks_the_account_when_access_was_revoked(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    await ann.post(f"{BASE}/caldav", CALDAV)
    fake_providers.calendar.fail_next(AuthRevoked("gone"))
    r = await ann.get(f"{BASE}/calendars")
    assert r.status_code == 409 and r.json()["code"] == "calendar_reconnect_needed"
    [account] = await _accounts(db_session)
    assert account.status == "reconnect_needed"
    assert (await ann.get(BASE)).json()["status"] == "reconnect_needed"


async def test_unauthenticated_calls_get_401(app, db_session, settings, fake_providers) -> None:
    from rumbo.common.db import get_session
    from rumbo.config import get_settings

    async def override():  # type: ignore[no-untyped-def]
        yield db_session

    app.dependency_overrides[get_session] = override
    app.dependency_overrides[get_settings] = lambda: settings
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://app.test") as client:
        for method, path in [
            ("GET", BASE),
            ("GET", f"{BASE}/calendars"),
            ("GET", f"{BASE}/google/callback?code=a&state=b"),
            ("POST", f"{BASE}/google/start"),
            ("POST", f"{BASE}/caldav"),
            ("DELETE", BASE),
        ]:
            r = await client.request(method, path)
            assert r.status_code == 401, (method, path)


async def test_writes_without_csrf_are_rejected(make_actor, fake_providers, db_session) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    for method, path, body in [
        ("POST", f"{BASE}/google/start", None),
        ("POST", f"{BASE}/caldav", CALDAV),
        ("DELETE", BASE, None),
    ]:
        r = await ann.client.request(method, path, json=body)
        assert r.status_code == 403, (method, path)
    assert await _accounts(db_session) == []


async def _link_trip(ann, db_session) -> uuid.UUID:  # type: ignore[no-untyped-def]
    r = await ann.post("/api/trips", {"title": "T", "travel_style": "road_trip"})
    assert r.status_code == 201, r.text
    return uuid.UUID(r.json()["id"])


async def test_disconnect_marks_account_and_links_for_cleanup(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    await ann.post(f"{BASE}/caldav", CALDAV)
    trip_id = await _link_trip(ann, db_session)
    [account] = await _accounts(db_session)
    user = await db_session.scalar(select(User).where(User.email == "ann@example.com"))
    assert user is not None
    db_session.add(
        TripCalendarLink(
            trip_id=trip_id, user_id=user.id, account_id=account.id, calendar_id="cal-1"
        )
    )
    await db_session.commit()

    assert (await ann.delete(BASE)).status_code == 204
    db_session.expire_all()
    [account] = await _accounts(db_session)
    assert account.status == "disconnecting"
    link = await db_session.scalar(select(TripCalendarLink))
    assert link is not None and link.status == "removing"
    assert (await ann.get(BASE)).json()["status"] == "disconnecting"
    # Idempotent while cleanup is pending.
    assert (await ann.delete(BASE)).status_code == 204


async def test_disconnect_without_links_deletes_the_account_at_once(
    make_actor, fake_providers, db_session
) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    await ann.post(f"{BASE}/caldav", CALDAV)
    assert (await ann.delete(BASE)).status_code == 204
    assert await _accounts(db_session) == []
    assert (await ann.delete(BASE)).status_code == 204


async def test_connect_start_is_rate_limited(make_actor, fake_providers) -> None:
    ann = await make_actor("ann@example.com")
    use_providers(ann, fake_providers)
    codes = [(await ann.post(f"{BASE}/google/start")).status_code for _ in range(12)]
    assert codes[:10] == [200] * 10
    assert 429 in codes[10:]


async def test_connect_and_disconnect_never_log_secrets(
    make_actor, fake_providers, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    ann = await make_actor("ann@example.com")
    state = await _start(ann, fake_providers)
    await _callback(ann, state, code="code-secret-xyz")
    verifier = fake_providers.oauth.exchanged[0][1]
    await ann.delete(BASE)
    use_providers(ann, fake_providers)
    await ann.post(f"{BASE}/caldav", CALDAV)
    await ann.delete(BASE)
    text = caplog.text
    for secret in (
        "code-secret-xyz",
        state,
        verifier,
        "app-pw-123",
        "access-secret",
        "refresh-secret",
    ):
        assert secret not in text


async def test_openapi_describes_the_routes_with_typed_responses(app) -> None:
    schema = app.openapi()
    assert f"{BASE}" in schema["paths"]
    for path in (f"{BASE}/google/start", f"{BASE}/caldav", f"{BASE}/calendars"):
        assert path in schema["paths"]
    ok = schema["paths"][BASE]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
    assert ok["$ref"].endswith("CalendarAccountOut")
