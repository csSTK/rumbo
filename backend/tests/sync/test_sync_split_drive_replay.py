"""'Split this drive' replayed like the client pushes it (features/trips/day/splitDrive.ts).

The outbox entries of the apply and of Undo go out in the client's push order (table rank,
positions ascending, queue order), in rounds as sync.ts runs them: entries with `after` wait until
the keys they name are acknowledged, a created day's overnight stop is linked in a follow-up, and a
`rebaseOnConflict` entry whose server row differs only in columns our own pushes move is pushed
again on the server's version.

The entry lists were dumped from the real writer (3 days, day 1 with stops a..e, 2 new days, the
old lodging on the split day only or also on day 2); ids are symbolic names mapped to UUIDs."""

import uuid
from typing import Any

import pytest
from sqlalchemy import select

from rumbo.integrations.routing import RoutedLeg
from rumbo.journal.models import JournalPhoto, TripTrack
from rumbo.trips.models import Day, Place
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.sync import _id, change, pull, push, trip_change

TABLES = ["trips", "places", "stays", "lodgings", "days", "stops"]
OWN_EFFECTS = {"version", "updated_at", "position"}

# Longitudes on one latitude; the router takes one hour per degree. The unsplit day drives
# a-b-c-d-e = 4 + 2 + 3 + 4 = 13 h; the parts are 3 h, 5 h and 5 h under a 6 h limit.
LON = {"a": 0, "s1": 3, "b": 4, "c": 6, "s2": 8, "d": 9, "e": 13}


class HourPerDegreeRouter(FakeRouter):
    async def route(self, origin, destination, profile, *, dimensions=None):  # type: ignore[no-untyped-def]
        self.calls.append((origin, destination, profile))
        hours = abs(destination[0] - origin[0])
        return RoutedLeg(
            int(hours * 80_000), int(hours * 3600), [origin, destination], (), None, None
        )


class Client:
    """The outbox and push loop of frontend/src/shared/offline/sync.ts, for one user."""

    def __init__(self, actor: Any) -> None:
        self.actor = actor
        self.entries: list[dict[str, Any]] = []
        self.known: dict[tuple[str, str], dict[str, Any]] = {}
        self.seq = 0
        self.rounds: list[list[str]] = []
        self.results: list[tuple[str, str]] = []  # (key, status) of every pushed entry

    async def pull(self) -> dict[str, Any]:
        body = await pull(self.actor)
        for table in TABLES:
            for row in body[table]:
                self.known[(table, row["id"])] = row
        return body

    def enqueue(
        self,
        table: str,
        id: str,
        data: dict[str, Any] | None = None,
        *,
        create: bool = False,
        deleted: bool = False,
        after: list[str] | None = None,
        rebase: bool = False,
    ) -> None:
        self.seq += 1
        row = None if create else self.known[(table, id)]
        self.entries.append(
            {
                "key": f"{table}:{id}",
                "table": table,
                "id": id,
                "base": None if create else row["version"],  # type: ignore[index]
                "before": row,
                "data": data or {},
                "deleted": deleted,
                "after": after or [],
                "rebase": rebase,
                "seq": self.seq,
                "conflict": None,
            }
        )

    @staticmethod
    def _rank(e: dict[str, Any]) -> tuple[float, int, int]:
        table = "days" if e["table"] in ("stays", "lodgings") and e["deleted"] else e["table"]
        table_rank = TABLES.index(table) + (0 if table == e["table"] else 0.5)
        position = 0
        if e["table"] in ("days", "stays"):
            if e["deleted"]:
                position = -2
            else:
                position = (
                    e["data"]["position"] if isinstance(e["data"].get("position"), int) else -1
                )
        return table_rank, position, e["seq"]

    @staticmethod
    def _only_ours(before: dict[str, Any] | None, server: dict[str, Any], written: dict) -> bool:  # type: ignore[type-arg]
        if before is None:
            return False
        return all(
            k in OWN_EFFECTS
            or (k == "overnight_stop_id" and k not in written)
            or before.get(k) == server.get(k)
            for k in {*before, *server}
        )

    async def _push_round(self) -> bool:
        keys = {e["key"] for e in self.entries}
        pending = [
            e
            for e in self.entries
            if e["conflict"] is None and not any(k in keys for k in e["after"])
        ]
        pending.sort(key=self._rank)
        waiting = any(
            e["conflict"] is None and any(k in keys for k in e["after"]) for e in self.entries
        )
        if not pending:
            return False
        self.rounds.append([e["key"] for e in pending])
        wire = [
            change(e["table"], e["id"], e["data"], e["base"], deleted=e["deleted"]) for e in pending
        ]
        r = await push(self.actor, *wire)
        # A push with a conflict answers 409 with the same per-row results.
        assert r.status_code in (200, 409), r.text
        follow = waiting
        for e, res in zip(pending, r.json()["results"], strict=True):
            self.results.append((e["key"], res["status"]))
            if res["status"] == "applied":
                self.entries.remove(e)
                server = res["row"]
                self.known[(e["table"], e["id"])] = server
                wanted = e["data"].get("overnight_stop_id")
                if (
                    e["table"] == "days"
                    and e["base"] is None
                    and not e["deleted"]
                    and isinstance(wanted, str)
                    and server["overnight_stop_id"] != wanted
                ):
                    # The server creates a day before its stops and dropped the overnight stop.
                    self.enqueue("days", e["id"], {"overnight_stop_id": wanted})
                    follow = True
            elif res["status"] == "conflict":
                row = res["row"]
                if (
                    e["rebase"]
                    and row
                    and not row["deleted_at"]
                    and self._only_ours(e["before"], row, e["data"])
                ):
                    e["rebase"], e["base"] = False, row["version"]
                    follow = True
                else:
                    e["conflict"] = row or {}
            else:
                raise AssertionError(f"rejected {e['key']}: {res}")
        return follow

    async def sync(self) -> None:
        """Push rounds until nothing is left to push, then pull (as syncNow does)."""
        for _ in range(10):
            if not await self._push_round():
                break
        await self.pull()


def _stop(day: str, place: str, pos: int, kind: str = "sight") -> dict[str, Any]:
    return {
        "day_id": day,
        "place_id": place,
        "position": pos,
        "kind": kind,
        "planned_arrival": None,
        "planned_departure": None,
        "duration_minutes": None,
        "notes": None,
        "source": "manual",
    }


async def _seed(a, db_session, lodging_on_d2: bool):  # type: ignore[no-untyped-def]
    """Dated road trip: 3 days in one stay, lodging L1 on day 1 (and 2), stops a..e on day 1."""
    names = [
        "trip",
        "stay",
        "L1",
        "d1",
        "d2",
        "d3",
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
        "g",
        "N1",
        "N2",
        "N3",
        "N4",
        "N5",
        "N6",
        "pa",
        "pb",
        "pc",
        "pd",
        "pe",
        "pf",
        "pg",
        "hotel",
        "c1",
        "c2",
    ]
    ids = {n: _id() for n in names}
    # Every place exists in the shared cache already (search results carry an external ref).
    lons = {f"p{k}": v for k, v in LON.items()} | {
        "pf": 14.0,
        "pg": 15.0,
        "hotel": 0.5,
        "c1": LON["s1"],
        "c2": LON["s2"],
    }
    for n in ("pa", "pb", "pc", "pd", "pe", "pf", "pg", "hotel", "c1", "c2"):
        db_session.add(
            Place(
                id=uuid.UUID(ids[n]),
                name=f"Place {n}",
                location=(lons[n], 40.0),
                country_code="ES",
                timezone="Europe/Madrid",
                external_ref=f"osm:{uuid.uuid4()}",
            )
        )
    await db_session.commit()
    r = await push(
        a,
        trip_change(
            ids["trip"],
            start_date="2027-05-01",
            end_date="2027-05-03",
            max_drive_minutes_per_day=360,
            vehicle_profile="car",
        ),
        change(
            "stays",
            ids["stay"],
            {"trip_id": ids["trip"], "place_id": ids["pa"], "nights": 3, "position": 0},
        ),
        change(
            "lodgings",
            ids["L1"],
            {
                "trip_id": ids["trip"],
                "place_id": ids["hotel"],
                "booking_id": None,
                "notes": "Late check-in",
            },
        ),
        *(
            change(
                "days",
                ids[d],
                {
                    "trip_id": ids["trip"],
                    "stay_id": ids["stay"],
                    "position": i,
                    "lodging_id": ids["L1"] if d == "d1" or (d == "d2" and lodging_on_d2) else None,
                },
            )
            for i, d in enumerate(("d1", "d2", "d3"))
        ),
        *(
            change("stops", ids[s], _stop(ids["d1"], ids["p" + s], i))
            for i, s in enumerate("abcde")
        ),
        change("stops", ids["f"], _stop(ids["d2"], ids["pf"], 0)),
        change("stops", ids["g"], _stop(ids["d3"], ids["pg"], 0)),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    r = await push(a, change("days", ids["d1"], {"overnight_stop_id": ids["e"]}, 1))
    assert r.json()["results"][0]["status"] == "applied", r.text
    return ids


def _enqueue_apply(c: Client, i: dict[str, str], lodging_on_d2: bool) -> None:
    """The entries writeSplitDrive queues (queue order = seq), for night 1 'c1' and night 2 'c2'."""
    t = i["trip"]
    e = c.enqueue
    day = {"trip_id": t, "title": None, "notes": None, "stay_id": i["stay"]}
    e(
        "days",
        i["N1"],
        {**day, "position": 1, "overnight_stop_id": None, "lodging_id": i["N5"]},
        create=True,
    )
    e(
        "days",
        i["N2"],
        {**day, "position": 2, "overnight_stop_id": i["e"], "lodging_id": i["N6"]},
        create=True,
    )
    if lodging_on_d2:
        # The old lodging's later day leaves it before the new days are inserted: no position.
        e("days", i["d2"], {"lodging_id": i["N6"]})
    else:
        e("days", i["d2"], {"position": 3})
    e("days", i["d3"], {"position": 4})
    # Moved stops are queued last first, each at the front of its target.
    e("stops", i["e"], {"day_id": i["N2"], "position": 0})
    e("stops", i["d"], {"day_id": i["N2"], "position": 0})
    e("stops", i["c"], {"day_id": i["N1"], "position": 0})
    e("stops", i["b"], {"day_id": i["N1"], "position": 0})
    e("days", i["d1"], {"overnight_stop_id": None})
    e("stops", i["N3"], _stop(i["d1"], i["c1"], 1, "sleep"), create=True)
    e("lodgings", i["L1"], {"place_id": i["c1"], "booking_id": None, "notes": None})
    e("stops", i["N4"], _stop(i["N1"], i["c2"], 2, "sleep"), create=True)
    e(
        "lodgings",
        i["N5"],
        {"trip_id": t, "place_id": i["c2"], "booking_id": None, "notes": None},
        create=True,
    )
    e(
        "lodgings",
        i["N6"],
        {"trip_id": t, "place_id": i["hotel"], "booking_id": None, "notes": "Late check-in"},
        create=True,
    )
    e("stays", i["stay"], {"nights": 5})
    e("trips", t, {"end_date": "2027-05-05"})


def _enqueue_undo(c: Client, i: dict[str, str], lodging_on_d2: bool) -> None:
    """The entries writeUndoSplitDrive queues once the apply has synced (`after`, rebase)."""
    e = c.enqueue
    k = lambda table, *names: [f"{table}:{i[n]}" for n in names]  # noqa: E731
    stops = k("stops", "b", "c", "d", "e")
    e("stops", i["N3"], deleted=True)
    e("stops", i["N4"], deleted=True)
    for s in "edcb":
        e("stops", i[s], {"day_id": i["d1"], "position": 1})
    e("days", i["d1"], {"overnight_stop_id": i["e"]}, after=stops, rebase=True)
    d2 = {"position": 1, **({"lodging_id": i["L1"]} if lodging_on_d2 else {})}
    both = [*stops, *k("days", "N1", "N2")]
    e("days", i["d2"], d2, after=both, rebase=True)
    e("days", i["d3"], {"position": 2}, after=both, rebase=True)
    e("days", i["N1"], deleted=True, after=stops, rebase=True)
    e("days", i["N2"], deleted=True, after=stops, rebase=True)
    after_days = [*k("days", "d1", "d2", "d3", "N1", "N2")]
    e("lodgings", i["N5"], deleted=True, after=after_days, rebase=True)
    e("lodgings", i["N6"], deleted=True, after=after_days, rebase=True)
    e("lodgings", i["L1"], {"place_id": i["hotel"], "booking_id": None, "notes": "Late check-in"})
    # Nights and end date wait for the day deletes (the client voids them when one is refused).
    deletes = k("days", "N1", "N2")
    e("stays", i["stay"], {"nights": 3}, after=deletes, rebase=True)
    e("trips", i["trip"], {"end_date": "2027-05-03"}, after=deletes, rebase=True)


def _live(body: dict, table: str) -> list[dict]:  # type: ignore[type-arg]
    return [r for r in body[table] if r["deleted_at"] is None]


def _by_position(rows: list[dict]) -> list[dict]:  # type: ignore[type-arg]
    return sorted(rows, key=lambda r: r["position"])


def _stops_of(body: dict, day: str) -> list[str]:  # type: ignore[type-arg]
    return [s["id"] for s in _by_position([s for s in _live(body, "stops") if s["day_id"] == day])]


def _assert_original(body: dict, i: dict[str, str], lodging_on_d2: bool) -> None:  # type: ignore[type-arg]
    days = _by_position(_live(body, "days"))
    assert [d["id"] for d in days] == [i["d1"], i["d2"], i["d3"]]
    assert [d["position"] for d in days] == [0, 1, 2]
    assert [d["lodging_id"] for d in days] == [i["L1"], i["L1"] if lodging_on_d2 else None, None]
    assert days[0]["overnight_stop_id"] == i["e"]
    assert _stops_of(body, i["d1"]) == [i[s] for s in "abcde"]
    assert _stops_of(body, i["d2"]) == [i["f"]] and _stops_of(body, i["d3"]) == [i["g"]]
    lodgings = _live(body, "lodgings")
    assert [(x["id"], x["place_id"], x["notes"]) for x in lodgings] == [
        (i["L1"], i["hotel"], "Late check-in")
    ]
    trip = next(t for t in body["trips"] if t["id"] == i["trip"])
    stay = next(s for s in body["stays"] if s["id"] == i["stay"])
    assert trip["end_date"] == "2027-05-03" and stay["nights"] == 3


def _assert_split(body: dict, i: dict[str, str], lodging_on_d2: bool) -> None:  # type: ignore[type-arg]
    days = _by_position(_live(body, "days"))
    assert [d["id"] for d in days] == [i["d1"], i["N1"], i["N2"], i["d2"], i["d3"]]
    assert [d["position"] for d in days] == [0, 1, 2, 3, 4]
    assert {d["stay_id"] for d in days} == {i["stay"]}
    assert [d["lodging_id"] for d in days] == [
        i["L1"],
        i["N5"],
        i["N6"],
        i["N6"] if lodging_on_d2 else None,
        None,
    ]
    assert [d["overnight_stop_id"] for d in days] == [None, None, i["e"], None, None]
    assert _stops_of(body, i["d1"]) == [i["a"], i["N3"]]
    assert _stops_of(body, i["N1"]) == [i["b"], i["c"], i["N4"]]
    assert _stops_of(body, i["N2"]) == [i["d"], i["e"]]
    assert _stops_of(body, i["d2"]) == [i["f"]] and _stops_of(body, i["d3"]) == [i["g"]]
    sleep = {s["id"]: s for s in _live(body, "stops") if s["kind"] == "sleep"}
    assert {k: v["place_id"] for k, v in sleep.items()} == {i["N3"]: i["c1"], i["N4"]: i["c2"]}
    lodgings = {x["id"]: x for x in _live(body, "lodgings")}
    assert {k: (v["place_id"], v["notes"]) for k, v in lodgings.items()} == {
        i["L1"]: (i["c1"], None),
        i["N5"]: (i["c2"], None),
        i["N6"]: (i["hotel"], "Late check-in"),
    }
    trip = next(t for t in body["trips"] if t["id"] == i["trip"])
    stay = next(s for s in body["stays"] if s["id"] == i["stay"])
    assert trip["end_date"] == "2027-05-05" and stay["nights"] == 5


def _statuses(c: Client) -> set[str]:
    return {s for _, s in c.results}


def _conflicts(c: Client, ids: dict[str, str]) -> set[str]:
    names = {v: k for k, v in ids.items()}
    return {f"{k.split(':')[0]}:{names[k.split(':')[1]]}" for k, s in c.results if s == "conflict"}


def _report(c: Client, ids: dict[str, str]) -> str:
    """Readable rounds and results for a failure message (ids back to their names)."""
    names = {v: k for k, v in ids.items()}

    def name(key: str) -> str:
        table, id = key.split(":")
        return f"{table}:{names.get(id, id[:6])}"

    rounds = [[name(k) for k in r] for r in c.rounds]
    results = [(name(k), s) for k, s in c.results if s != "applied"]
    left = [name(e["key"]) for e in c.entries]
    return f"rounds={rounds}\nnot applied={results}\nleft={left}"


@pytest.mark.parametrize("lodging_on_d2", [False, True])
async def test_apply_then_undo_replay_without_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session, lodging_on_d2
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    router = HourPerDegreeRouter()
    _use(a, router)
    ids = await _seed(a, db_session, lodging_on_d2)
    assert (await a.invite(ids["trip"], "b@example.com", "editor")).status_code == 201
    c = Client(a)
    await c.pull()
    original = await pull(a)
    _assert_original(original, ids, lodging_on_d2)

    # The unsplit day is a 13 h day under the 6 h limit.
    r = await a.get(f"/api/trips/{ids['trip']}/feasibility")
    day1 = [x for x in r.json() if x["code"] == "drive_time_exceeded"]
    assert [x["params"]["hours"] for x in day1] == [13.0], r.text

    _enqueue_apply(c, ids, lodging_on_d2)
    await c.sync()
    assert _statuses(c) == {"applied"} and not c.entries, _report(c, ids)
    _assert_split(await pull(a), ids, lodging_on_d2)
    # A second member sees all of it.
    _assert_split(await pull(b), ids, lodging_on_d2)

    # The server recomputed the legs: no split day is over the limit any more.
    r = await a.get(f"/api/trips/{ids['trip']}/feasibility")
    assert r.status_code == 200
    assert [x for x in r.json() if x["code"] == "drive_time_exceeded"] == [], r.text

    c.results.clear()
    c.rounds.clear()
    _enqueue_undo(c, ids, lodging_on_d2)
    await c.sync()
    # Undo pushes in steps; a day whose version moved under our own earlier step (a stop leaving it
    # clears its overnight stop; a restored lodging detaches) conflicts once and is pushed again.
    assert not c.entries and _conflicts(c, ids) <= {"days:N2", "days:d2"}, _report(c, ids)
    _assert_original(await pull(a), ids, lodging_on_d2)
    _assert_original(await pull(b), ids, lodging_on_d2)
    r = await a.get(f"/api/trips/{ids['trip']}/feasibility")
    assert [x["params"]["hours"] for x in r.json() if x["code"] == "drive_time_exceeded"] == [13.0]


async def test_stale_replay_conflicts_when_another_member_changed_a_moved_stop(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    _use(a, HourPerDegreeRouter())
    ids = await _seed(a, db_session, False)
    assert (await a.invite(ids["trip"], "b@example.com", "editor")).status_code == 201
    c = Client(a)
    await c.pull()
    # b edits stop d (moved to a new day by the split) after a's last pull.
    stop = c.known[("stops", ids["d"])]
    r = await push(b, change("stops", ids["d"], {"notes": "Closed on Sunday"}, stop["version"]))
    assert r.json()["results"][0]["status"] == "applied", r.text

    _enqueue_apply(c, ids, False)
    await c.sync()
    assert ("stops:" + ids["d"], "conflict") in c.results
    body = await pull(a)
    moved = next(s for s in body["stops"] if s["id"] == ids["d"])
    assert moved["notes"] == "Closed on Sunday" and moved["day_id"] == ids["d1"]
    assert next(e for e in c.entries if e["key"] == "stops:" + ids["d"])["conflict"]


@pytest.mark.parametrize("kind", ["photo", "track"])
async def test_undo_delete_of_a_created_day_with_an_upload_is_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session, kind
) -> None:
    """Photos and GPX tracks are online only, so the device cannot see them: its Undo marks the
    created days' deletes (`undo_guard`) and the server refuses to delete a day that has one."""
    a = await make_actor("a@example.com")
    _use(a, HourPerDegreeRouter())
    ids = await _seed(a, db_session, False)
    c = Client(a)
    await c.pull()
    _enqueue_apply(c, ids, False)
    await c.sync()
    assert not c.entries, _report(c, ids)
    day = uuid.UUID(ids["N1"])
    if kind == "photo":
        db_session.add(
            JournalPhoto(
                day_id=day,
                storage_key=uuid.uuid4().hex,
                thumb_key=uuid.uuid4().hex,
                width=10,
                height=10,
                content_type="image/jpeg",
                size=1,
            )
        )
    else:
        db_session.add(TripTrack(day_id=day, geometry=[(1.0, 1.0), (2.0, 2.0)], point_count=2))
    await db_session.commit()
    version = c.known[("days", ids["N1"])]["version"]
    guard = {"undo_guard": True}
    r = await push(a, change("days", ids["N1"], guard, version, deleted=True))
    result = r.json()["results"][0]
    assert (result["status"], result["code"]) == ("rejected", "split_undo_has_content"), r.text
    live = (await db_session.execute(select(Day.deleted_at).where(Day.id == day))).scalar_one()
    assert live is None
    # Without the marker a plain delete is unchanged (the user's own delete).
    r = await push(a, change("days", ids["N1"], {}, version, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
