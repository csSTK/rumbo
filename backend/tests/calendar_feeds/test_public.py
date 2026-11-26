import hashlib

from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

from rumbo.common.ratelimit import RateLimiter
from tests.bookings.conftest import new_booking
from tests.helpers.trips import _day, _trip
from tests.trips.test_stays_api import _cached, _stay


def _anon(actor, ip: str = "198.51.100.7") -> AsyncClient:  # type: ignore[no-untyped-def]
    return AsyncClient(
        transport=ASGITransport(app=actor.app, client=(ip, 1)),
        base_url="https://app.test",
    )


async def _feed(actor, trip: str) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/calendar-feed")
    assert r.status_code == 201, r.text
    return r.json()["url"].removeprefix("https://app.test/api/calendar/").removesuffix(".ics")


async def _setup(make_actor):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    t = await _trip(owner, start_date="2027-05-01", end_date="2027-05-03")
    await _day(owner, t, title="Day one")
    return owner, t, await _feed(owner, t)


async def test_valid_token_serves_calendar_with_headers(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner, _, token = await _setup(make_actor)
    r = await _anon(owner).get(f"/api/calendar/{token}.ics")
    assert r.status_code == 200, r.text
    assert r.text.startswith("BEGIN:VCALENDAR")
    assert r.headers["content-type"] == "text/calendar; charset=utf-8"
    assert r.headers["cache-control"] == "private, no-cache"
    assert r.headers["x-robots-tag"] == "noindex"
    assert r.headers["referrer-policy"] == "no-referrer"
    assert "set-cookie" not in r.headers
    assert r.headers["etag"] == '"' + hashlib.sha256(r.content).hexdigest() + '"'


async def test_if_none_match_answers_304_without_body(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner, _, token = await _setup(make_actor)
    anon = _anon(owner)
    etag = (await anon.get(f"/api/calendar/{token}.ics")).headers["etag"]
    r = await anon.get(f"/api/calendar/{token}.ics", headers={"If-None-Match": etag})
    assert r.status_code == 304 and r.content == b""
    assert r.headers["etag"] == etag and "set-cookie" not in r.headers
    r = await anon.get(f"/api/calendar/{token}.ics", headers={"If-None-Match": '"other"'})
    assert r.status_code == 200


async def test_etag_and_body_change_after_edits(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, token = await _setup(make_actor)
    anon = _anon(owner)
    seen = [await anon.get(f"/api/calendar/{token}.ics")]
    day = (await owner.get(f"/api/trips/{t}/days")).json()[0]

    r = await owner.patch(f"/api/trips/{t}/days/{day['id']}", {"title": "Renamed"})
    assert r.status_code == 200, r.text
    seen.append(await anon.get(f"/api/calendar/{token}.ics"))

    await new_booking(owner, t, type="train", provider="CP", starts_at="2027-05-01T08:00:00+00:00")
    seen.append(await anon.get(f"/api/calendar/{token}.ics"))

    place = await _cached(db_session, "Hotel Lisboa")
    await _stay(owner, t, place, 1)
    r = await owner.post(f"/api/trips/{t}/lodgings", {"place_id": place, "day_ids": [day["id"]]})
    assert r.status_code == 201, r.text
    seen.append(await anon.get(f"/api/calendar/{token}.ics"))

    assert len({r.headers["etag"] for r in seen}) == 4
    assert len({r.text for r in seen}) == 4


async def test_invalid_tokens_all_return_the_same_404(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner, t, token = await _setup(make_actor)
    anon = _anon(owner)

    new_token = await _feed(owner, t)  # rotates `token` away
    assert new_token != token
    revoked = await _feed(owner, t)
    assert (await owner.delete(f"/api/trips/{t}/calendar-feed")).status_code == 204

    member = await make_actor("m@example.com")
    assert (await owner.invite(t, "m@example.com", "viewer")).status_code == 201
    mtoken = await _feed(member, t)
    me = (await member.get("/api/auth/me")).json()["id"]
    assert (await owner.delete(f"/api/trips/{t}/members/{me}")).status_code == 204
    assert (await owner.invite(t, "m@example.com", "viewer")).status_code == 201  # rejoined

    t2 = await _trip(owner)
    dtoken = await _feed(owner, t2)
    assert (await owner.delete(f"/api/trips/{t2}")).status_code == 204

    bodies = set()
    for tok in ("x" * 43, token, revoked, mtoken, dtoken):
        r = await anon.get(f"/api/calendar/{tok}.ics")
        assert r.status_code == 404, tok
        assert "set-cookie" not in r.headers
        assert r.headers["x-robots-tag"] == "noindex"
        bodies.add(r.content)
    assert len(bodies) == 1
    # The current token of the active feed still works.
    assert (await anon.get(f"/api/calendar/{revoked}.ics")).status_code == 404
    assert (await anon.get(f"/api/calendar/{await _feed(member, t)}.ics")).status_code == 200


async def test_subscriber_locale_is_used(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner, t, _ = await _setup(make_actor)
    await db_session.execute(
        text("UPDATE users SET locale = 'de' WHERE email = :e"), {"e": owner.email}
    )
    await db_session.commit()
    await new_booking(owner, t, type="train", starts_at="2027-05-01T08:00:00+00:00")
    token = await _feed(owner, t)
    r = await _anon(owner).get(f"/api/calendar/{token}.ics")
    assert "Zug" in r.text


async def test_rate_limited_per_ip_for_valid_and_unknown_tokens(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner, _, token = await _setup(make_actor)
    owner.app.state.calendar_limiter = RateLimiter(3, 60)
    anon = _anon(owner)
    responses = [await anon.get(f"/api/calendar/{token}.ics") for _ in range(5)]
    assert [r.status_code for r in responses] == [200, 200, 200, 429, 429]
    assert responses[3].headers["Retry-After"] == "60"
    other = _anon(owner, "198.51.100.99")
    codes = [(await other.get(f"/api/calendar/{'u' * 43}.ics")).status_code for _ in range(5)]
    assert codes == [404, 404, 404, 429, 429]


async def test_limit_is_configurable(make_actor, settings) -> None:  # type: ignore[no-untyped-def]
    settings.calendar_feed_rate_limit = 1
    owner, _, token = await _setup(make_actor)
    anon = _anon(owner)
    assert (await anon.get(f"/api/calendar/{token}.ics")).status_code == 200
    assert (await anon.get(f"/api/calendar/{token}.ics")).status_code == 429
