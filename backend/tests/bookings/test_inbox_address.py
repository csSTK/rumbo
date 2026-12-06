import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.errors import InboxNotConfigured
from rumbo.bookings.inbox import forwarding_address
from rumbo.config import Settings, get_settings
from tests.ai_settings.conftest import KEY, put
from tests.bookings.conftest import Actor

ADDRESS = "/api/inbox/address"
CFG = "/api/ai-settings/providers"
IMAP = "trips@example.com"


async def _user(db: AsyncSession, email: str) -> User:
    return (await db.execute(select(User).where(User.email == email))).scalar_one()


def _with_imap(actor: Actor, imap_address: str | None) -> None:
    base = actor.app.dependency_overrides[get_settings]()  # type: ignore[attr-defined]
    updated = base.model_copy(update={"imap_address": imap_address})
    actor.app.dependency_overrides[get_settings] = lambda: updated  # type: ignore[attr-defined]


async def _with_ai_key(actor: Actor) -> None:
    r = await put(actor, f"{CFG}/anthropic", {"api_key": KEY})
    assert r.status_code == 200, r.text


# --- pure helper -------------------------------------------------------------------------


def test_forwarding_address_is_plus_addressed() -> None:
    assert forwarding_address("abc_DEF-123", "trips@example.com") == (
        "trips+abc_DEF-123@example.com"
    )


@pytest.mark.parametrize(
    "bad",
    ["", "trips", "@example.com", "trips@", "trips+old@example.com", "a b@example.com"],
)
def test_forwarding_address_rejects_malformed_setting(bad: str) -> None:
    with pytest.raises(InboxNotConfigured):
        forwarding_address("tok", bad)


def test_forwarding_address_without_setting_is_clear_error() -> None:
    with pytest.raises(InboxNotConfigured) as e:
        forwarding_address("tok", None)
    assert e.value.status_code == 503
    assert e.value.code == "INBOX_NOT_CONFIGURED"
    assert "IMAP_ADDRESS" in str(e.value.detail)


def test_imap_address_setting_defaults_to_none(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/db")
    monkeypatch.setenv("RUMBO_SECRET_KEY", "s")
    monkeypatch.delenv("IMAP_ADDRESS", raising=False)
    assert Settings(_env_file=None).imap_address is None  # type: ignore[call-arg]
    monkeypatch.setenv("IMAP_ADDRESS", "trips@example.com")
    assert Settings(_env_file=None).imap_address == "trips@example.com"  # type: ignore[call-arg]


# --- API ---------------------------------------------------------------------------------


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.get(ADDRESS)).status_code == 401


async def test_without_ai_key_is_403(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _with_imap(a, IMAP)
    r = await a.get(ADDRESS)
    assert r.status_code == 403
    assert r.json()["code"] == "AI_KEY_REQUIRED"


async def test_with_ai_key_returns_stable_personal_address(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    a = await make_actor("a@example.com")
    _with_imap(a, IMAP)
    await _with_ai_key(a)
    token = (await _user(db_session, "a@example.com")).inbox_token

    first = await a.get(ADDRESS)
    assert first.status_code == 200
    assert first.json() == {"address": f"trips+{token}@example.com"}
    assert (await a.get(ADDRESS)).json() == first.json()


async def test_each_user_gets_their_own_address(  # type: ignore[no-untyped-def]
    make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    for actor in (a, b):
        _with_imap(actor, IMAP)
        await _with_ai_key(actor)
    addr_a = (await a.get(ADDRESS)).json()["address"]
    addr_b = (await b.get(ADDRESS)).json()["address"]
    assert addr_a != addr_b
    assert addr_a.startswith("trips+") and addr_b.startswith("trips+")


async def test_absent_setting_is_clear_503(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _with_imap(a, None)
    await _with_ai_key(a)
    r = await a.get(ADDRESS)
    assert r.status_code == 503
    assert r.json()["code"] == "INBOX_NOT_CONFIGURED"
    assert "IMAP_ADDRESS" in r.json()["message"]


async def test_malformed_setting_is_same_503(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _with_imap(a, "trips+x@example.com")
    await _with_ai_key(a)
    r = await a.get(ADDRESS)
    assert r.status_code == 503
    assert r.json()["code"] == "INBOX_NOT_CONFIGURED"


# --- rotation ----------------------------------------------------------------------------

ROTATE = "/api/inbox/address/rotate"


async def test_rotate_requires_session_and_csrf(client, make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    assert (await client.post(ROTATE)).status_code in (401, 403)
    a = await make_actor("a@example.com")
    _with_imap(a, IMAP)
    r = await a.client.post(ROTATE)  # session cookie but no CSRF header
    assert r.status_code == 403


async def test_rotate_changes_token_and_returns_new_address(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    for actor in (a, b):
        _with_imap(actor, IMAP)
        await _with_ai_key(actor)
    old = (await _user(db_session, "a@example.com")).inbox_token
    b_before = (await b.get(ADDRESS)).json()

    r = await a.post(ROTATE)
    assert r.status_code == 200
    await db_session.rollback()  # see the request's committed change
    new = (await _user(db_session, "a@example.com")).inbox_token
    assert new != old
    assert r.json() == {"address": f"trips+{new}@example.com"}
    assert (await a.get(ADDRESS)).json() == r.json()  # the GET shows the new one
    assert (await b.get(ADDRESS)).json() == b_before  # other users unaffected


async def test_rotate_works_without_ai_key_so_a_leak_can_always_be_revoked(  # type: ignore[no-untyped-def]
    make_actor, fake_factory
) -> None:
    a = await make_actor("a@example.com")
    _with_imap(a, IMAP)
    assert (await a.post(ROTATE)).status_code == 200


async def test_rotate_without_imap_setting_is_503_and_keeps_the_token(  # type: ignore[no-untyped-def]
    make_actor, fake_factory, db_session
) -> None:
    a = await make_actor("a@example.com")
    _with_imap(a, IMAP)
    await _with_ai_key(a)
    before = (await a.get(ADDRESS)).json()
    token_before = (await _user(db_session, "a@example.com")).inbox_token
    _with_imap(a, None)
    r = await a.post(ROTATE)
    assert r.status_code == 503
    assert r.json()["code"] == "INBOX_NOT_CONFIGURED"
    await db_session.rollback()  # see anything the request committed
    assert (await _user(db_session, "a@example.com")).inbox_token == token_before
    _with_imap(a, IMAP)
    assert (await a.get(ADDRESS)).json() == before


async def test_rotate_is_rate_limited(make_actor, fake_factory) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _with_imap(a, IMAP)
    responses = [await a.post(ROTATE) for _ in range(8)]
    codes = [r.status_code for r in responses]
    assert codes[0] == 200
    assert codes[-1] == 429
    retry_after = responses[-1].headers["Retry-After"]
    assert retry_after.isdigit()
    assert int(retry_after) > 0
