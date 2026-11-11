"""Chat assistant test helpers: a trip with two places, days and a chat session; message sender."""

from rumbo.trips.models import Place
from tests.helpers.ai import KEY

NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def setup_chat(make_actor, db, email="a@example.com", ai=True):  # type: ignore[no-untyped-def]
    a = await make_actor(email)
    if ai:
        r = await a.client.put(
            "/api/ai-settings/providers/anthropic",
            json={"api_key": KEY},
            headers=a._headers(),
        )
        assert r.status_code == 200, r.text
    tid = (await a.post("/api/trips", NEW)).json()["id"]
    place = Place(name="Cabo", location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon")
    other = Place(name="Sintra", location=(-9.4, 38.8), country_code="PT", timezone="Europe/Lisbon")
    db.add_all([place, other])
    await db.commit()
    d1 = (await a.post(f"/api/trips/{tid}/days", {"title": "Arrive"})).json()
    d2 = (await a.post(f"/api/trips/{tid}/days", {"title": "Coast"})).json()
    s1 = (
        await a.post(f"/api/trips/{tid}/days/{d1['id']}/stops", {"place_id": str(place.id)})
    ).json()
    sess = (await a.post(f"/api/trips/{tid}/chat-sessions", {})).json()
    return a, tid, d1, d2, s1, sess["id"], place, other


async def send_message(actor, sid, text="hi", **extra):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/chat-sessions/{sid}/messages",
        json={"text": text, **extra},
        headers=actor._headers(),
    )
