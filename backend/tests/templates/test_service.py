import pytest
from fastapi import HTTPException
from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.common.errors import CodedHTTPException
from rumbo.templates import service
from rumbo.templates.models import TripTemplate
from rumbo.trips.models import Trip
from tests.trips.test_snapshot import _world


async def _owner(db) -> User:  # type: ignore[no-untyped-def]
    return await db.scalar(select(User).where(User.email == "owner@example.com"))


async def test_save_summary_and_source_link(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    user = await _owner(db_session)
    out = await service.save_template(db_session, user, trip, "member", "T", None)
    assert out.stay_names == ["Lisbon", "Porto"] and out.day_count == 2
    row = await db_session.get(TripTemplate, out.id)
    assert row is not None and row.source_trip_id == trip.id and row.schema_version == 1
    shared = await service.save_template(
        db_session, user, trip, "public", "S", None, keep_source=False
    )
    row = await db_session.get(TripTemplate, shared.id)
    assert row is not None and row.source_trip_id is None


async def test_list_skips_unreadable_templates_but_get_reports_422(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    trip, _ = await _world(make_actor, db_session)
    user = await _owner(db_session)
    good = await service.save_template(db_session, user, trip, "member", "Good", None)
    bad = await service.save_template(db_session, user, trip, "member", "Bad", None)
    row = await db_session.get(TripTemplate, bad.id)
    assert row is not None
    row.payload = {"schema_version": 1}
    await db_session.flush()
    assert [t.id for t in await service.list_templates(db_session, user)] == [good.id]
    with pytest.raises(CodedHTTPException) as exc:
        await service.get_template(db_session, user, bad.id)
    assert exc.value.code == "template_unsupported"


async def test_limit_and_size_checks_write_nothing(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    user = await _owner(db_session)
    monkeypatch.setattr(service, "MAX_TEMPLATES_PER_USER", 0)
    with pytest.raises(CodedHTTPException) as exc:
        await service.save_template(db_session, user, trip, "member", "T", None)
    assert exc.value.code == "template_limit_reached"
    monkeypatch.setattr(service, "MAX_TEMPLATES_PER_USER", 100)
    monkeypatch.setattr(service, "MAX_PAYLOAD_BYTES", 10)
    with pytest.raises(CodedHTTPException) as exc:
        await service.save_template(db_session, user, trip, "member", "T", None)
    assert exc.value.status_code == 413
    assert await db_session.scalar(select(TripTemplate.id)) is None
    assert isinstance(await db_session.get(Trip, trip.id), Trip)


async def test_other_users_template_is_not_found(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    trip, _ = await _world(make_actor, db_session)
    owner = await _owner(db_session)
    out = await service.save_template(db_session, owner, trip, "member", "T", None)
    other = await db_session.scalar(select(User).where(User.email == "member@example.com"))
    with pytest.raises(HTTPException) as exc:
        await service.get_template(db_session, other, out.id)
    assert exc.value.status_code == 404
