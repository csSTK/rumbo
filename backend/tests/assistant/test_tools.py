import dataclasses
import json
import uuid

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.tools import ToolContext, run_tool, specs_for_role, tools_for_role
from rumbo.auth.models import User
from rumbo.integrations.geocoding import GeocodedPlace, GeocodingError
from rumbo.integrations.llm.types import ToolSpec
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip, TripMember

READ = {
    "get_trip",
    "get_day",
    "search_places",
    "get_route_leg",
    "run_feasibility",
    "search_accommodation",
    "get_budget_summary",
    "get_weather",
    "get_bookings",
    "search_travel",
}
WRITE = {
    "propose_changes",
    "set_stay_nights",
    "propose_checklist_items",
    "set_lodging",
    "propose_expense",
}


class FakeGeocoder:
    def __init__(self) -> None:
        self.calls: list[tuple[str, tuple[float, float] | None]] = []
        self.langs: list[str | None] = []
        self.error = False

    async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
        self.calls.append((query, near))
        self.langs.append(lang)
        if self.error:
            raise GeocodingError("boom")
        return [
            GeocodedPlace(
                name=f"{query} {i}",
                longitude=-8.6 + i,
                latitude=41.1,
                address="Rua 1",
                country_code="PT",
                timezone="Europe/Lisbon",
                category="beach",
                external_ref=f"ext-{uuid.uuid4().hex}",
            )
            for i in range(2)
        ]


class World:
    def __init__(self) -> None:
        self.geocoder = FakeGeocoder()


async def _user(db: AsyncSession) -> User:
    u = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
    db.add(u)
    await db.flush()
    return u


async def _place(db: AsyncSession, name: str = "Porto") -> Place:
    p = Place(name=name, location=(-8.61, 41.15), country_code="PT", timezone="Europe/Lisbon")
    db.add(p)
    await db.flush()
    return p


async def _trip(db: AsyncSession, user: User, role: str = "owner", **extra):  # type: ignore[no-untyped-def]
    t = Trip(title="Iberia", travel_style="road_trip", vehicle_profile="car", **extra)
    db.add(t)
    await db.flush()
    db.add(TripMember(trip_id=t.id, user_id=user.id, role=role))
    d1 = Day(trip_id=t.id, position=0, title="Arrive")
    d2 = Day(trip_id=t.id, position=1, title="Coast")
    db.add_all([d1, d2])
    await db.flush()
    p = await _place(db)
    stops = [
        Stop(day_id=d1.id, position=0, place_id=p.id, kind="sight"),
        Stop(day_id=d1.id, position=1, place_id=p.id, kind="food"),
        Stop(day_id=d2.id, position=0, place_id=p.id, kind="sleep"),
    ]
    db.add_all(stops)
    await db.flush()
    return t, [d1, d2], stops, p


def _ctx(db, user, trip, role, geocoder=None):  # type: ignore[no-untyped-def]
    return ToolContext(
        db=db,
        access=TripAccess(trip=trip, user=user, role=role),
        geocoder=geocoder or FakeGeocoder(),
    )


async def _run(ctx, name, args):  # type: ignore[no-untyped-def]
    r = await run_tool(ctx, name, args)
    return r, (json.loads(r.content) if r.content.startswith(("{", "[")) else None)


async def test_registry_by_role() -> None:
    assert {t.name for t in tools_for_role("viewer")} == READ
    for role in ("editor", "owner"):
        assert {t.name for t in tools_for_role(role)} == READ | WRITE
    specs = specs_for_role("editor")
    assert all(isinstance(s, ToolSpec) for s in specs)
    for s in specs:
        assert s.input_schema["type"] == "object"
        assert "$ref" not in json.dumps(s.input_schema)
        json.dumps(s.input_schema)


async def test_viewer_cannot_call_proposal_tool(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u, role="viewer")
    ctx = _ctx(db_session, u, t, "viewer")
    r, _ = await _run(
        ctx,
        "propose_changes",
        {"summary": "x", "ops": [{"op": "rename_day", "day_id": str(days[0].id), "title": "N"}]},
    )
    assert r.is_error and r.proposal is None


async def test_unknown_tool_and_bad_input_are_tool_errors(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    ctx = _ctx(db_session, u, t, "owner")
    assert (await run_tool(ctx, "drop_tables", {})).is_error
    assert (await run_tool(ctx, "get_day", {})).is_error
    assert (await run_tool(ctx, "get_day", {"day_id": "nope"})).is_error
    assert (await run_tool(ctx, "get_day", {"day_id": str(days[0].id), "extra": 1})).is_error
    assert (await run_tool(ctx, "get_trip", "not a dict")).is_error  # type: ignore[arg-type]


async def test_get_trip_is_compact_without_internal_fields(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    r, data = await _run(_ctx(db_session, u, t, "owner"), "get_trip", {})
    assert not r.is_error
    assert data["title"] == "Iberia"
    assert [d["title"] for d in data["days"]] == ["Arrive", "Coast"]
    assert [d["stop_count"] for d in data["days"]] == [2, 1]
    text = r.content
    for banned in ("version", "created_at", "updated_at", "external_ref", "deleted_at"):
        assert banned not in text


async def test_get_day_returns_stops_and_404s_for_other_trip(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    t2, days2, stops2, _ = await _trip(db_session, u)
    ctx = _ctx(db_session, u, t, "viewer")
    r, data = await _run(ctx, "get_day", {"day_id": str(days[0].id)})
    assert [s["kind"] for s in data["stops"]] == ["sight", "food"]
    assert data["stops"][0]["place"]["name"] == "Porto"
    r2, _ = await _run(ctx, "get_day", {"day_id": str(days2[0].id)})
    assert r2.is_error and "not found" in r2.content.lower()
    assert str(days2[0].id) not in r2.content


async def test_other_users_trip_is_not_reachable_via_ids(db_session) -> None:
    a, b = await _user(db_session), await _user(db_session)
    ta, da, sa, _ = await _trip(db_session, a)
    tb, db_days, sb, _ = await _trip(db_session, b)
    ctx = _ctx(db_session, a, ta, "owner")
    for name, args in [
        ("get_day", {"day_id": str(db_days[0].id)}),
        ("get_route_leg", {"from_stop_id": str(sb[0].id), "to_stop_id": str(sb[1].id)}),
        ("search_places", {"query": "x", "near_stop_id": str(sb[0].id)}),
        (
            "propose_changes",
            {"summary": "s", "ops": [{"op": "remove_stop", "stop_id": str(sb[0].id)}]},
        ),
        (
            "propose_changes",
            {
                "summary": "s",
                "ops": [{"op": "rename_day", "day_id": str(db_days[0].id), "title": "x"}],
            },
        ),
        (
            "propose_changes",
            {
                "summary": "s",
                "ops": [
                    {"op": "move_stop", "stop_id": str(sa[0].id), "day_id": str(db_days[0].id)}
                ],
            },
        ),
    ]:
        r = await run_tool(ctx, name, args)
        assert r.is_error, name
        assert r.proposal is None
    # Tool data never mentions the other trip.
    r, data = await _run(ctx, "get_trip", {})
    assert str(tb.id) not in r.content
    r, data = await _run(ctx, "run_feasibility", {})
    assert not r.is_error and str(tb.id) not in r.content


async def test_get_route_leg(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    from datetime import UTC, datetime

    db_session.add(
        RouteLeg(
            trip_id=t.id,
            from_stop_id=stops[0].id,
            to_stop_id=stops[1].id,
            mode="drive",
            distance_m=12345,
            duration_s=900,
            geometry=[(-8.6, 41.1), (-8.5, 41.2)],
            toll_countries=["PT"],
            unpaved_m=800,
            has_ferry=True,
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    ctx = _ctx(db_session, u, t, "viewer")
    r, data = await _run(
        ctx, "get_route_leg", {"from_stop_id": str(stops[0].id), "to_stop_id": str(stops[1].id)}
    )
    assert data["status"] == "computed" and data["distance_km"] == 12.3
    assert data["duration_min"] == 15 and data["toll_countries"] == ["PT"]
    assert data["unpaved_m"] == 800 and data["has_ferry"] is True
    assert "geometry" not in data
    r, data = await _run(
        ctx, "get_route_leg", {"from_stop_id": str(stops[1].id), "to_stop_id": str(stops[2].id)}
    )
    assert not r.is_error and data["status"] == "uncomputed"
    r, _ = await _run(
        ctx, "get_route_leg", {"from_stop_id": str(stops[0].id), "to_stop_id": str(stops[2].id)}
    )
    assert r.is_error  # not consecutive


async def test_search_places_passes_the_chat_language_to_the_geocoder(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    geo = FakeGeocoder()
    ctx = dataclasses.replace(_ctx(db_session, u, t, "viewer", geo), locale="de")
    await _run(ctx, "search_places", {"query": "beach"})
    assert geo.langs == ["de"]


async def test_search_places_biases_and_exposes_ids(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    geo = FakeGeocoder()
    ctx = _ctx(db_session, u, t, "viewer", geo)
    r, data = await _run(
        ctx, "search_places", {"query": "beach", "near": {"longitude": -9, "latitude": 38}}
    )
    assert not r.is_error and len(data["places"]) == 2
    assert geo.calls[-1] == ("beach", (-9.0, 38.0))
    assert "external_ref" not in r.content and "ext-" not in r.content
    pid = uuid.UUID(data["places"][0]["place_id"])
    assert pid in ctx.known_place_ids
    # bias defaults to the trip's first stop
    await _run(ctx, "search_places", {"query": "cafe"})
    assert geo.calls[-1][1] == pytest.approx((-8.61, 41.15))
    # invalid coordinates
    r, _ = await _run(
        ctx, "search_places", {"query": "x", "near": {"longitude": 500, "latitude": 0}}
    )
    assert r.is_error
    # provider failure is a tool error without details
    geo.error = True
    r, _ = await _run(ctx, "search_places", {"query": "x"})
    assert r.is_error and "boom" not in r.content


async def test_run_feasibility(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    t.max_drive_minutes_per_day = 10
    from datetime import UTC, datetime

    db_session.add(
        RouteLeg(
            trip_id=t.id,
            from_stop_id=stops[0].id,
            to_stop_id=stops[1].id,
            mode="drive",
            distance_m=100000,
            duration_s=3600,
            geometry=[(-8.6, 41.1), (-8.5, 41.2)],
            toll_countries=[],
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    r, data = await _run(_ctx(db_session, u, t, "viewer"), "run_feasibility", {})
    assert any(i["code"] == "drive_time_exceeded" for i in data["issues"])


async def _propose(ctx, ops, summary="plan"):  # type: ignore[no-untyped-def]
    return await run_tool(ctx, "propose_changes", {"summary": summary, "ops": ops})


async def test_propose_changes_returns_proposal_and_never_writes(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    ctx = _ctx(db_session, u, t, "editor")
    r, sdata = await _run(ctx, "search_places", {"query": "beach"})
    new_place = sdata["places"][0]["place_id"]
    res = await _propose(
        ctx,
        [
            {
                "op": "add_stop",
                "day_id": str(days[1].id),
                "place_id": new_place,
                "kind": "sight",
                "position": 0,
            },
            {"op": "add_stop", "day_id": str(days[1].id), "place_id": str(p.id)},
            {
                "op": "move_stop",
                "stop_id": str(stops[0].id),
                "day_id": str(days[1].id),
                "position": 1,
            },
            {"op": "remove_stop", "stop_id": str(stops[1].id)},
            {"op": "rename_day", "day_id": str(days[0].id), "title": "Beach day"},
        ],
    )
    assert not res.is_error, res.content
    assert res.proposal["summary"] == "plan"
    assert [o["op"] for o in res.proposal["ops"]] == [
        "add_stop",
        "add_stop",
        "move_stop",
        "remove_stop",
        "rename_day",
    ]
    json.dumps(res.proposal)
    # nothing was written
    await db_session.refresh(days[0])
    assert days[0].title == "Arrive"
    from sqlalchemy import func, select

    n = await db_session.scalar(
        select(func.count()).select_from(Stop).where(Stop.deleted_at.is_(None))
    )
    assert n == 3
    assert "confirm" in res.content.lower()


@pytest.mark.parametrize(
    "bad_op",
    [
        {"op": "add_stop", "day_id": "{day}", "place_id": str(uuid.uuid4())},  # unknown place
        {"op": "add_stop", "day_id": str(uuid.uuid4()), "place_id": "{place}"},  # unknown day
        {"op": "remove_stop", "stop_id": str(uuid.uuid4())},
        {"op": "rename_day", "day_id": "{day}", "title": ""},
        {"op": "rename_day", "day_id": "{day}", "title": "x" * 201},
        {"op": "rename_day", "day_id": "{day}"},
        {"op": "delete_trip"},
        {"op": "add_stop", "day_id": "{day}", "place_id": "{place}", "kind": "weird"},
        {"op": "add_stop", "day_id": "{day}", "place_id": "{place}", "position": -1},
        {"op": "add_stop", "day_id": "{day}", "place_id": "{place}", "evil": 1},
    ],
)
async def test_propose_changes_rejects_invalid_ops(db_session, bad_op) -> None:  # type: ignore[no-untyped-def]
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    ctx = _ctx(db_session, u, t, "owner")
    bad = {
        k: (str(days[0].id) if v == "{day}" else str(p.id) if v == "{place}" else v)
        for k, v in bad_op.items()
    }
    r = await _propose(ctx, [bad])
    assert r.is_error and r.proposal is None


async def test_propose_changes_limits(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    ctx = _ctx(db_session, u, t, "owner")
    assert (await _propose(ctx, [])).is_error
    many = [{"op": "rename_day", "day_id": str(days[0].id), "title": str(i)} for i in range(31)]
    assert (await _propose(ctx, many)).is_error
    # same stop touched twice
    twice = [
        {"op": "remove_stop", "stop_id": str(stops[0].id)},
        {"op": "move_stop", "stop_id": str(stops[0].id), "day_id": str(days[1].id)},
    ]
    assert (await _propose(ctx, twice)).is_error
    # place not from search or the trip
    other = await _place(db_session, "Elsewhere")
    r = await _propose(
        ctx, [{"op": "add_stop", "day_id": str(days[0].id), "place_id": str(other.id)}]
    )
    assert r.is_error


async def test_deleted_day_and_stop_are_not_found(db_session) -> None:
    from datetime import UTC, datetime

    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    days[1].deleted_at = datetime.now(UTC)
    stops[0].deleted_at = datetime.now(UTC)
    await db_session.flush()
    ctx = _ctx(db_session, u, t, "owner")
    assert (await run_tool(ctx, "get_day", {"day_id": str(days[1].id)})).is_error
    r = await _propose(ctx, [{"op": "remove_stop", "stop_id": str(stops[0].id)}])
    assert r.is_error


async def test_get_day_place_country_is_normalised_or_left_out(db_session) -> None:
    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    p.country_code = "ZZ"  # Porto: resolved by its point
    sea = Place(name="Sea", location=(-30.0, -30.0), country_code="", timezone="UTC")
    db_session.add(sea)
    await db_session.flush()
    stops[1].place_id = sea.id
    await db_session.flush()
    ctx = _ctx(db_session, u, t, "viewer")
    r, data = await _run(ctx, "get_day", {"day_id": str(days[0].id)})
    places = [s["place"] for s in data["stops"]]
    assert places[0]["country"] == "PT"
    assert "country" not in places[1]
    assert "ZZ" not in r.content


async def test_search_places_country_is_normalised_or_left_out(db_session) -> None:
    class Geo(FakeGeocoder):
        async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
            hits = await super().search(query, near, bbox, scope, lang)
            hits[0] = dataclasses.replace(hits[0], country_code="ZZ")  # -8.6, 41.1: Portugal
            hits[1] = dataclasses.replace(hits[1], country_code="", longitude=-30.0, latitude=-30.0)
            return hits

    u = await _user(db_session)
    t, days, stops, p = await _trip(db_session, u)
    ctx = _ctx(db_session, u, t, "viewer", Geo())
    r, data = await _run(ctx, "search_places", {"query": "beach"})
    assert data["places"][0]["country"] == "PT"
    assert "country" not in data["places"][1]
    assert "ZZ" not in r.content
