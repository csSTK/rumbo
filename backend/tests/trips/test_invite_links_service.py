import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import hash_token
from rumbo.common.errors import CodedHTTPException
from rumbo.config import Settings
from rumbo.trips import invite_links
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Trip, TripInviteLink, TripMember
from rumbo.trips.schemas import InviteLinkCreate
from tests.helpers.db import _trip

SETTINGS = Settings(
    database_url="postgresql+asyncpg://x:x@localhost/x",
    secret_key="test-secret",  # type: ignore[arg-type]  # noqa: S106
    public_app_url="https://app.test/",
)


async def _access(db: AsyncSession) -> TripAccess:
    user = User(email="owner@example.com")
    db.add(user)
    trip = await _trip(db)
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db.commit()
    return TripAccess(trip=trip, user=user, role="owner")


def _body(role: str = "editor", **kw: object) -> InviteLinkCreate:
    return InviteLinkCreate(role=role, **kw)  # type: ignore[arg-type]


async def _rows(db: AsyncSession, trip: Trip) -> list[TripInviteLink]:
    return list(
        (await db.scalars(select(TripInviteLink).where(TripInviteLink.trip_id == trip.id))).all()
    )


async def test_create_stores_only_the_hash_and_returns_url_once(db_session: AsyncSession) -> None:
    access = await _access(db_session)
    created = await invite_links.create_link(db_session, SETTINGS, access, _body())
    row = (await _rows(db_session, access.trip))[0]
    assert row.token_hash == hash_token(created.token)
    assert created.token not in (row.token_hash,)
    assert created.url == f"https://app.test/join/{created.token}"
    assert row.max_uses == 20 and row.use_count == 0 and row.created_by_user_id == access.user.id
    assert timedelta(days=6, hours=23) < row.expires_at - datetime.now(UTC) <= timedelta(days=7)


async def test_second_create_for_active_role_conflicts_other_role_and_after_revoke_ok(
    db_session: AsyncSession,
) -> None:
    access = await _access(db_session)
    first = await invite_links.create_link(db_session, SETTINGS, access, _body("editor"))
    with pytest.raises(CodedHTTPException) as exc:
        await invite_links.create_link(db_session, SETTINGS, access, _body("editor"))
    assert exc.value.status_code == 409 and exc.value.code == "invite_link_exists"
    await invite_links.create_link(db_session, SETTINGS, access, _body("viewer"))
    await invite_links.revoke_link(db_session, access, first.id)
    await invite_links.create_link(db_session, SETTINGS, access, _body("editor"))
    assert len(await _rows(db_session, access.trip)) == 3


@pytest.mark.parametrize("dead", ["expired", "used_up"])
async def test_dead_unrevoked_link_does_not_block_a_new_one(
    db_session: AsyncSession, dead: str
) -> None:
    access = await _access(db_session)
    first = await invite_links.create_link(db_session, SETTINGS, access, _body(max_uses=2))
    values = (
        {"expires_at": datetime.now(UTC) - timedelta(minutes=1)}
        if dead == "expired"
        else {"use_count": 2}
    )
    await db_session.execute(
        update(TripInviteLink).where(TripInviteLink.id == first.id).values(**values)
    )
    await db_session.commit()
    assert await invite_links.list_links(db_session, access.trip.id) == []
    await invite_links.create_link(db_session, SETTINGS, access, _body())
    assert len(await invite_links.list_links(db_session, access.trip.id)) == 1


async def test_list_has_members_and_never_token_or_hash(db_session: AsyncSession) -> None:
    access = await _access(db_session)
    created = await invite_links.create_link(db_session, SETTINGS, access, _body())
    joiner = User(email="mia@example.com", display_name="Mia")
    db_session.add(joiner)
    await db_session.flush()
    db_session.add(
        TripMember(
            trip_id=access.trip.id, user_id=joiner.id, role="editor", joined_via_link_id=created.id
        )
    )
    await db_session.commit()
    [out] = await invite_links.list_links(db_session, access.trip.id)
    dumped = out.model_dump_json()
    assert created.token not in dumped and hash_token(created.token) not in dumped
    assert "token" not in out.model_dump()
    assert [(m.user_id, m.display_name) for m in out.members] == [(joiner.id, "Mia")]


async def test_rotate_keeps_state_and_kills_the_old_token(db_session: AsyncSession) -> None:
    access = await _access(db_session)
    created = await invite_links.create_link(
        db_session, SETTINGS, access, _body(expires_in_days=14, max_uses=5)
    )
    await db_session.execute(
        update(TripInviteLink).where(TripInviteLink.id == created.id).values(use_count=3)
    )
    await db_session.commit()
    rotated = await invite_links.rotate_link(db_session, SETTINGS, access, created.id)
    assert rotated.token != created.token and rotated.id == created.id
    row = (await _rows(db_session, access.trip))[0]
    assert row.token_hash == hash_token(rotated.token)
    assert (row.use_count, row.max_uses, row.expires_at) == (3, 5, created.expires_at)
    hashes = await db_session.scalars(select(TripInviteLink.token_hash))
    assert hash_token(created.token) not in hashes.all()


async def test_rotate_of_dead_or_unknown_link_is_not_found(db_session: AsyncSession) -> None:
    access = await _access(db_session)
    created = await invite_links.create_link(db_session, SETTINGS, access, _body())
    await invite_links.revoke_link(db_session, access, created.id)
    for link_id in (created.id, uuid.uuid4()):
        with pytest.raises(HTTPException) as exc:
            await invite_links.rotate_link(db_session, SETTINGS, access, link_id)
        assert exc.value.status_code == 404


async def test_revoke_is_idempotent_and_scoped_to_the_trip(db_session: AsyncSession) -> None:
    access = await _access(db_session)
    other = await _access_other(db_session)
    created = await invite_links.create_link(db_session, SETTINGS, access, _body())
    with pytest.raises(HTTPException) as exc:
        await invite_links.revoke_link(db_session, other, created.id)
    assert exc.value.status_code == 404
    assert (await _rows(db_session, access.trip))[0].revoked_at is None
    await invite_links.revoke_link(db_session, access, created.id)
    first = (await _rows(db_session, access.trip))[0].revoked_at
    await invite_links.revoke_link(db_session, access, created.id)
    assert first is not None
    assert (await _rows(db_session, access.trip))[0].revoked_at == first


async def _access_other(db: AsyncSession) -> TripAccess:
    user = User(email="other@example.com")
    db.add(user)
    trip = await _trip(db)
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db.commit()
    return TripAccess(trip=trip, user=user, role="owner")


def test_schema_rejects_owner_role_bad_expiry_and_max_uses() -> None:
    from pydantic import ValidationError

    for bad in (
        {"role": "owner"},
        {"role": "editor", "expires_in_days": 3},
        {"role": "editor", "max_uses": 0},
        {"role": "editor", "max_uses": 101},
    ):
        with pytest.raises(ValidationError):
            InviteLinkCreate(**bad)  # type: ignore[arg-type]
