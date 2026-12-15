import math
import threading
import uuid

from sqlalchemy import delete, false, func, select

from rumbo.common.ratelimit import RateLimiter
from rumbo.common.storage import FileStorage
from rumbo.config import get_settings
from rumbo.journal import tracks
from rumbo.journal.models import TripTrack
from tests.journal.conftest import member, setup, stored_files


def gpx(points: list[tuple[float, float]], kind: str = "trk", ns: str = "1.1") -> bytes:
    tag = "trkpt" if kind == "trk" else "rtept"
    pts = "".join(f'<{tag} lat="{lat}" lon="{lon}"/>' for lat, lon in points)
    body = f"<trk><trkseg>{pts}</trkseg></trk>" if kind == "trk" else f"<rte>{pts}</rte>"
    return (
        f'<?xml version="1.0"?><gpx version="{ns}" creator="t" '
        f'xmlns="http://www.topografix.com/GPX/{ns.replace(".", "/")}">{body}</gpx>'
    ).encode()


TURNS = [(38.0, -9.0), (38.1, -9.0), (38.1, -8.9), (38.2, -8.9)]


async def put(actor, trip, day, data: bytes, ctype: str = "application/gpx+xml"):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/days/{day}/track",
        files={"file": ("t.gpx", data, ctype)},
        headers=actor._headers(),
    )


async def test_valid_track_is_stored_and_returned_as_geojson(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await put(a, t, d, gpx(TURNS))
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["day_id"] == d and body["point_count"] == 4 and body["source"] == "gpx"
    got = (await a.get(f"/api/trips/{t}/days/{d}/track")).json()
    assert got["geometry"]["type"] == "LineString"
    assert got["geometry"]["coordinates"][0] == [-9.0, 38.0]
    assert len(got["geometry"]["coordinates"]) == 4
    assert stored_files(storage) == []


async def test_route_points_are_accepted_and_gpx_1_0(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await put(a, t, d, gpx(TURNS, kind="rte", ns="1.0"))
    assert r.status_code == 201 and r.json()["point_count"] == 4


async def test_long_track_is_simplified_to_5000_points(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    pts = [
        (38.0 + i * 1e-5 + (0.0005 if i % 2 else 0.0), -9.0 + math.sin(i / 50) * 0.01)
        for i in range(12000)
    ]
    r = await put(a, t, d, gpx(pts))
    assert r.status_code == 201, r.text
    n = r.json()["point_count"]
    assert 2 <= n <= 5000
    coords = (await a.get(f"/api/trips/{t}/days/{d}/track")).json()["geometry"]["coordinates"]
    assert len(coords) == n
    assert coords[0] == [pts[0][1], pts[0][0]] and coords[-1] == [pts[-1][1], pts[-1][0]]


async def test_too_many_points_refused(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    assert (await put(a, t, d, gpx([(38.1, -9.1)] * 50_001))).status_code == 422
    assert (await a.get(f"/api/trips/{t}/days/{d}/track")).status_code == 404


async def test_xml_entity_attack_refused(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    bomb = (
        b'<?xml version="1.0"?><!DOCTYPE gpx [<!ENTITY a "aaaaaaaaaa">'
        b'<!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]>'
        b'<gpx version="1.1"><trk><trkseg><trkpt lat="1" lon="&b;"/><trkpt lat="2" lon="2"/>'
        b"</trkseg></trk></gpx>"
    )
    assert (await put(a, t, d, bomb)).status_code == 422
    xxe = (
        b'<?xml version="1.0"?><!DOCTYPE gpx [<!ENTITY x SYSTEM "file:///etc/passwd">]>'
        b'<gpx version="1.1"><metadata><name>&x;</name></metadata></gpx>'
    )
    assert (await put(a, t, d, xxe)).status_code == 422
    assert (await a.get(f"/api/trips/{t}/days/{d}/track")).status_code == 404


async def test_non_gpx_refused(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    assert (await put(a, t, d, b"\x89PNG\r\n\x1a\n")).status_code == 422
    assert (await put(a, t, d, b"<html><body/></html>")).status_code == 422
    assert (await put(a, t, d, b"<gpx><trk><trkseg></trkseg></trk></gpx>")).status_code == 422
    one = gpx([(1.0, 1.0)])
    assert (await put(a, t, d, one)).status_code == 422
    bad = gpx([(95.0, 1.0), (1.0, 1.0)])
    assert (await put(a, t, d, bad)).status_code == 422
    nan = gpx([(1.0, 1.0), (1.0, 2.0)]).replace(b'lat="1.0" lon="2.0"', b'lat="nan" lon="2.0"')
    assert (await put(a, t, d, nan)).status_code == 422


async def test_size_cap(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    base = a.app.dependency_overrides[get_settings]()
    small = base.model_copy(update={"gpx_max_bytes": 500})
    a.app.dependency_overrides[get_settings] = lambda: small
    assert (await put(a, t, d, gpx(TURNS * 50))).status_code == 413


async def test_second_upload_replaces(make_actor, storage: FileStorage, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    assert (await put(a, t, d, gpx(TURNS))).status_code == 201
    r = await put(a, t, d, gpx(TURNS[:3]))
    assert r.status_code == 200 and r.json()["point_count"] == 3
    got = (await a.get(f"/api/trips/{t}/days/{d}/track")).json()
    assert got["point_count"] == 3
    count = await db_session.scalar(
        select(func.count()).select_from(TripTrack).where(TripTrack.day_id == uuid.UUID(d))
    )
    assert count == 1


async def test_roles_and_scoping(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    assert (await put(a, t, d, gpx(TURNS))).status_code == 201
    assert (await a.get(f"/api/trips/{t}/days/{d}/track")).status_code == 200
    stranger = await member(make_actor, storage, "s@example.com")
    assert (await put(stranger, t, d, gpx(TURNS))).status_code == 404
    assert (await stranger.get(f"/api/trips/{t}/days/{d}/track")).status_code == 404
    # a foreign day id under the caller's own trip is 404, as is an unknown one
    trip2 = (await stranger.post("/api/trips", {"title": "B", "travel_style": "road_trip"})).json()[
        "id"
    ]
    day2 = (await stranger.post(f"/api/trips/{trip2}/days", {})).json()["id"]
    assert (await put(a, t, day2, gpx(TURNS))).status_code == 404
    assert (await a.get(f"/api/trips/{t}/days/{day2}/track")).status_code == 404
    assert (await put(a, t, str(uuid.uuid4()), gpx(TURNS))).status_code == 404


async def test_viewer_reads_but_cannot_write(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    await put(a, t, d, gpx(TURNS))
    viewer = await member(make_actor, storage, "v@example.com")
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    assert (await viewer.get(f"/api/trips/{t}/days/{d}/track")).status_code == 200
    assert (await put(viewer, t, d, gpx(TURNS))).status_code == 403


async def test_no_track_is_404(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    assert (await a.get(f"/api/trips/{t}/days/{d}/track")).status_code == 404


async def test_worst_case_upload_completes_within_bounds(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    pts = [
        (38.0 + math.sin(i / 7) * 0.02 + (i % 2) * 0.0004, -9.0 + math.cos(i / 11) * 0.02)
        for i in range(50_000)
    ]
    data = gpx([(round(lat, 5), round(lon, 5)) for lat, lon in pts])
    assert len(data) < 2 * 1024 * 1024
    r = await put(a, t, d, data)
    assert r.status_code == 201, r.text
    assert 2 <= r.json()["point_count"] <= 5000


async def test_too_many_elements_refused(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    junk = b"<x/>" * 200_001
    data = (
        b'<gpx version="1.1"><metadata>' + junk + b"</metadata>"
        b'<trk><trkseg><trkpt lat="1" lon="1"/><trkpt lat="2" lon="2"/></trkseg></trk></gpx>'
    )
    assert len(data) < 2 * 1024 * 1024
    assert (await put(a, t, d, data)).status_code == 422


async def test_parse_and_simplify_run_off_the_event_loop(
    make_actor,  # type: ignore[no-untyped-def]
    storage: FileStorage,
    monkeypatch,  # type: ignore[no-untyped-def]
) -> None:
    a, t, d = await setup(make_actor, storage)
    loop_thread = threading.get_ident()
    seen: dict[str, int] = {}
    real_parse, real_simplify = tracks.parse_gpx, tracks.simplify

    def parse(data: bytes):  # type: ignore[no-untyped-def]
        seen["parse"] = threading.get_ident()
        return real_parse(data)

    def simplify(points):  # type: ignore[no-untyped-def]
        seen["simplify"] = threading.get_ident()
        return real_simplify(points)

    monkeypatch.setattr(tracks, "parse_gpx", parse)
    monkeypatch.setattr(tracks, "simplify", simplify)
    assert (await put(a, t, d, gpx(TURNS))).status_code == 201
    assert set(seen) == {"parse", "simplify"}
    assert all(ident != loop_thread for ident in seen.values())


async def test_track_days_lists_only_days_with_a_track(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await a.get(f"/api/trips/{t}/track-days")
    assert r.status_code == 200, r.text
    assert r.json() == {"day_ids": []}
    assert (await put(a, t, d, gpx(TURNS))).status_code == 201
    assert (await a.get(f"/api/trips/{t}/track-days")).json() == {"day_ids": [d]}


async def test_track_days_readable_by_viewer_and_scoped_to_members(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    await put(a, t, d, gpx(TURNS))
    viewer = await member(make_actor, storage, "v2@example.com")
    stranger = await member(make_actor, storage, "s@example.com")
    assert (await a.invite(t, "v2@example.com", "viewer")).status_code == 201
    assert (await viewer.get(f"/api/trips/{t}/track-days")).json() == {"day_ids": [d]}
    assert (await stranger.get(f"/api/trips/{t}/track-days")).status_code == 404


async def test_track_days_drops_a_deleted_day(make_actor, storage: FileStorage, db_session) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy import update

    from rumbo.trips.models import Day

    a, t, d = await setup(make_actor, storage)
    await put(a, t, d, gpx(TURNS))
    await db_session.execute(
        update(Day).where(Day.id == uuid.UUID(d)).values(deleted_at=func.now())
    )
    await db_session.commit()
    assert (await a.get(f"/api/trips/{t}/track-days")).json() == {"day_ids": []}


async def test_track_days_requires_a_session(make_actor, storage: FileStorage, client) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    await put(a, t, d, gpx(TURNS))
    assert (await client.get(f"/api/trips/{t}/track-days")).status_code == 401


async def test_track_days_never_leaks_another_trips_days(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, ta, da = await setup(make_actor, storage)
    await put(a, ta, da, gpx(TURNS))
    b = await member(make_actor, storage, "b@example.com")
    tb = (await b.post("/api/trips", {"title": "Spain", "travel_style": "road_trip"})).json()["id"]
    db_day = (await b.post(f"/api/trips/{tb}/days", {})).json()["id"]
    await put(b, tb, db_day, gpx(TURNS))
    assert (await b.get(f"/api/trips/{ta}/track-days")).status_code == 404
    assert (await b.get(f"/api/trips/{tb}/track-days")).json() == {"day_ids": [db_day]}
    assert (await a.get(f"/api/trips/{ta}/track-days")).json() == {"day_ids": [da]}


async def test_replace_that_loses_the_race_to_a_concurrent_upload_is_409(
    make_actor,  # type: ignore[no-untyped-def]
    storage: FileStorage,
    monkeypatch,  # type: ignore[no-untyped-def]
) -> None:
    a, t, d = await setup(make_actor, storage)
    assert (await put(a, t, d, gpx(TURNS))).status_code == 201
    # Simulate the race at the save point: the replace's DELETE sees nothing (as if a concurrent
    # upload had not committed yet), so the INSERT collides with the existing row on
    # uq_trip_tracks_day_id and the database raises IntegrityError.
    monkeypatch.setattr(tracks, "delete", lambda model: delete(model).where(false()))
    r = await put(a, t, d, gpx(TURNS[:3]))
    assert r.status_code == 409, r.text
    monkeypatch.undo()
    got = (await a.get(f"/api/trips/{t}/days/{d}/track")).json()
    assert got["point_count"] == 4


async def test_track_without_trk_points_falls_back_to_rte_points(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    rte = "".join(f'<rtept lat="{lat}" lon="{lon}"/>' for lat, lon in TURNS)
    data = (
        '<?xml version="1.0"?><gpx version="1.1" creator="t" '
        'xmlns="http://www.topografix.com/GPX/1/1">'
        "<trk><trkseg></trkseg></trk>"
        f"<rte>{rte}</rte></gpx>"
    ).encode()
    r = await put(a, t, d, data)
    assert r.status_code == 201, r.text
    assert r.json()["point_count"] == 4
    got = (await a.get(f"/api/trips/{t}/days/{d}/track")).json()
    assert got["geometry"]["coordinates"] == [[lon, lat] for lat, lon in TURNS]


async def test_track_upload_rate_limited(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    # A small limit with an hour-long window: the outcome cannot depend on how fast uploads run.
    # Each upload goes to a new day, since a replace on the same day answers 200, not 201.
    a.app.state.track_upload_limiter = RateLimiter(3, 3600.0)
    days = [d] + [(await a.post(f"/api/trips/{t}/days", {})).json()["id"] for _ in range(3)]
    codes = [(await put(a, t, day, gpx(TURNS))).status_code for day in days]
    assert codes == [201, 201, 201, 429]
