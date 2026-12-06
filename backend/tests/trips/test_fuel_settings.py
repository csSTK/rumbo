from datetime import date
from decimal import Decimal

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.budget.models import FxRate
from tests.helpers.budget import _setup
from tests.helpers.sync import _id, pull, push, trip_change

RATE_DATE = date(2026, 11, 6)
USD_ON_EUR_TRIP = Decimal("1.626364")  # 1.789 USD at 1 / 1.10 = 0.90909091 EUR per USD


async def _seed_rates(db: AsyncSession) -> None:
    for currency, rate in (("USD", "1.10"), ("GBP", "0.85")):
        db.add(FxRate(rate_date=RATE_DATE, currency=currency, rate=Decimal(rate)))
    await db.flush()


async def _trip(make_actor, db, style="road_trip", vehicle="car", **extra):  # type: ignore[no-untyped-def]
    body = {"title": "Portugal", "travel_style": style, **extra}
    if vehicle:
        body["vehicle_profile"] = vehicle
    a, b, c, d, ids, t = await _setup(make_actor, db, **body)
    return a, b, c, d, t


def _price(r) -> Decimal | None:  # type: ignore[no-untyped-def]
    value = r.json()["fuel_price_trip"]
    return None if value is None else Decimal(value)


async def test_patch_converts_price_at_full_precision_and_stores_rate_date(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session)
    r = await a.patch(
        f"/api/trips/{t}",
        {"fuel_consumption_per_100": "6.5", "fuel_price": "1.789", "fuel_price_currency": "USD"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert Decimal(body["fuel_consumption_per_100"]) == Decimal("6.5")
    assert Decimal(body["fuel_price"]) == Decimal("1.789")
    assert body["fuel_price_currency"] == "USD"
    assert _price(r) == USD_ON_EUR_TRIP
    assert body["fuel_price_rate_date"] == RATE_DATE.isoformat()
    got = (await a.get(f"/api/trips/{t}")).json()
    assert Decimal(got["fuel_price_trip"]) == USD_ON_EUR_TRIP


async def test_price_currency_defaults_to_trip_currency(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, t = await _trip(make_actor, db_session, currency="GBP")
    r = await a.patch(f"/api/trips/{t}", {"fuel_price": "1.55"})
    assert r.status_code == 200, r.text
    assert r.json()["fuel_price_currency"] == "GBP"
    assert _price(r) == Decimal("1.55")


async def test_same_currency_needs_no_rate(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, t = await _trip(make_actor, db_session)
    r = await a.patch(f"/api/trips/{t}", {"fuel_price": "1.7890", "fuel_price_currency": "EUR"})
    assert _price(r) == Decimal("1.789")
    assert r.json()["fuel_price_rate_date"] == date.today().isoformat()


async def test_changing_price_currency_or_trip_currency_reconverts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session)
    url = f"/api/trips/{t}"
    await a.patch(url, {"fuel_price": "1.789", "fuel_price_currency": "USD"})
    r = await a.patch(url, {"fuel_price": "2"})
    assert _price(r) == Decimal("1.818182")
    r = await a.patch(url, {"fuel_price_currency": "GBP"})
    assert _price(r) == (Decimal("2") * Decimal("1.17647059")).quantize(Decimal("1e-6"))
    r = await a.patch(url, {"currency": "USD"})
    assert r.status_code == 200, r.text
    # GBP -> USD: 1.10 / 0.85 = 1.29411765
    assert _price(r) == (Decimal("2") * Decimal("1.29411765")).quantize(Decimal("1e-6"))


async def test_client_sent_converted_fields_are_ignored(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session)
    r = await a.patch(
        f"/api/trips/{t}",
        {
            "fuel_price": "1.789",
            "fuel_price_currency": "USD",
            "fuel_price_trip": "99",
            "fuel_price_rate_date": "2020-01-01",
        },
    )
    assert r.status_code == 200, r.text
    assert _price(r) == USD_ON_EUR_TRIP
    assert r.json()["fuel_price_rate_date"] == RATE_DATE.isoformat()
    r = await a.patch(f"/api/trips/{t}", {"fuel_price_trip": "99"})
    assert _price(r) == USD_ON_EUR_TRIP


async def test_missing_rate_stores_null_converted_price(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, t = await _trip(make_actor, db_session)
    r = await a.patch(f"/api/trips/{t}", {"fuel_price": "1.789", "fuel_price_currency": "USD"})
    assert r.status_code == 200, r.text
    assert r.json()["fuel_price_trip"] is None
    assert r.json()["fuel_price_rate_date"] is None
    assert Decimal(r.json()["fuel_price"]) == Decimal("1.789")


async def test_clearing_the_price_clears_converted_fields(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session)
    url = f"/api/trips/{t}"
    await a.patch(
        url, {"fuel_consumption_per_100": "6", "fuel_price": "1.789", "fuel_price_currency": "USD"}
    )
    r = await a.patch(url, {"fuel_price": None})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["fuel_price"] is None
    assert body["fuel_price_currency"] is None
    assert body["fuel_price_trip"] is None
    assert body["fuel_price_rate_date"] is None
    assert Decimal(body["fuel_consumption_per_100"]) == Decimal("6")


def _code(r) -> object:  # type: ignore[no-untyped-def]
    body = r.json()
    return body.get("code") or body.get("error", {}).get("code")


async def test_rejects_settings_on_trips_without_a_vehicle_road_trip(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    for style, vehicle in (("city_trip", None), ("backpacking", None), ("road_trip", None)):
        a, _, _, _, t = await _trip(make_actor, db_session, style=style, vehicle=vehicle)
        for body in ({"fuel_consumption_per_100": "6"}, {"fuel_price": "1.5"}):
            r = await a.patch(f"/api/trips/{t}", body)
            assert r.status_code == 422, (style, r.text)
            assert _code(r) == "fuel_settings_not_applicable", (style, r.text)


async def test_sync_push_rejects_settings_on_a_not_applicable_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, t = await _trip(make_actor, db_session, style="city_trip", vehicle=None)
    version = (await a.get(f"/api/trips/{t}")).json()["version"]
    r = await push(
        a, trip_change(t, version, travel_style="city_trip", fuel_consumption_per_100="6")
    )
    res = r.json()["results"][0]
    assert res["status"] == "rejected", res
    assert res["code"] == "fuel_settings_not_applicable", res
    row = next(x for x in (await pull(a))["trips"] if x["id"] == t)
    assert row["fuel_consumption_per_100"] is None


async def test_rejects_out_of_range_values(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, t = await _trip(make_actor, db_session)
    for body, field in (
        ({"fuel_consumption_per_100": "0"}, "fuel_consumption_per_100"),
        ({"fuel_consumption_per_100": "101"}, "fuel_consumption_per_100"),
        ({"fuel_price": "0"}, "fuel_price"),
        ({"fuel_price": "-1"}, "fuel_price"),
        ({"fuel_price": "1.5", "fuel_price_currency": "XXQ"}, "fuel_price_currency"),
    ):
        r = await a.patch(f"/api/trips/{t}", body)
        assert r.status_code == 422, body
        assert field in str(r.json()), (body, r.text)
    r = await a.patch(f"/api/trips/{t}", {"fuel_price_currency": "USD"})
    assert r.status_code == 422
    assert _code(r) == "fuel_price_missing", r.text


async def test_settings_are_kept_after_leaving_the_driving_styles(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session)
    url = f"/api/trips/{t}"
    await a.patch(
        url,
        {"fuel_consumption_per_100": "6.5", "fuel_price": "1.789", "fuel_price_currency": "USD"},
    )
    r = await a.patch(url, {"title": "Renamed"})
    assert Decimal(r.json()["fuel_consumption_per_100"]) == Decimal("6.5")
    assert _price(r) == USD_ON_EUR_TRIP
    r = await a.patch(url, {"travel_style": "city_trip"})
    assert r.status_code == 200, r.text
    assert Decimal(r.json()["fuel_price"]) == Decimal("1.789")
    assert _price(r) == USD_ON_EUR_TRIP
    # the converted price still follows a trip currency change while hidden
    r = await a.patch(url, {"currency": "USD"})
    assert r.status_code == 200, r.text
    assert _price(r) == Decimal("1.789")


async def test_unconvertible_price_stores_null_over_patch_and_sync(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    for currency, rate in (("USD", "1.10"), ("IDR", "99999999")):
        db_session.add(FxRate(rate_date=RATE_DATE, currency=currency, rate=Decimal(rate)))
    await db_session.flush()
    a, _, _, _, t = await _trip(make_actor, db_session, currency="IDR")
    fuel = {"fuel_price": "999999", "fuel_price_currency": "EUR"}
    r = await a.patch(f"/api/trips/{t}", fuel)
    assert r.status_code == 200, r.text
    assert r.json()["fuel_price_trip"] is None
    assert r.json()["fuel_price_rate_date"] is None
    assert Decimal(r.json()["fuel_price"]) == Decimal("999999")
    version = r.json()["version"]
    r = await push(
        a,
        trip_change(
            t,
            version,
            vehicle_profile="car",
            currency="IDR",
            fuel_price="999998",
            fuel_price_currency="EUR",
        ),
    )
    assert r.json()["results"][0]["status"] == "applied", r.text
    row = next(x for x in (await pull(a))["trips"] if x["id"] == t)
    assert Decimal(row["fuel_price"]) == Decimal("999998")
    assert row["fuel_price_trip"] is None


async def test_viewer_cannot_change_and_outsider_gets_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, d, t = await _trip(make_actor, db_session)
    body = {"fuel_consumption_per_100": "6"}
    assert (await c.patch(f"/api/trips/{t}", body)).status_code == 403
    assert (await d.patch(f"/api/trips/{t}", body)).status_code == 404
    assert (await b.patch(f"/api/trips/{t}", body)).status_code == 200


async def test_switching_between_ev_and_combustion_clears_settings(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session, vehicle="ev")
    url = f"/api/trips/{t}"
    fuel = {"fuel_consumption_per_100": "18", "fuel_price": "0.4", "fuel_price_currency": "USD"}
    assert (await a.patch(url, fuel)).status_code == 200
    r = await a.patch(url, {"vehicle_profile": "car"})
    assert r.status_code == 200, r.text
    body = r.json()
    for field in (*fuel, "fuel_price_trip", "fuel_price_rate_date"):
        assert body[field] is None, field
    # car -> camper keeps them
    await a.patch(url, {"fuel_consumption_per_100": "7", "fuel_price": "1.5"})
    r = await a.patch(url, {"vehicle_profile": "camper"})
    assert Decimal(r.json()["fuel_consumption_per_100"]) == Decimal("7")
    assert Decimal(r.json()["fuel_price"]) == Decimal("1.5")
    assert r.json()["fuel_price_trip"] is not None
    # settings sent together with the switch apply
    r = await a.patch(url, {"vehicle_profile": "ev", "fuel_consumption_per_100": "20"})
    assert Decimal(r.json()["fuel_consumption_per_100"]) == Decimal("20")
    assert r.json()["fuel_price"] is None


async def test_sync_push_converts_and_pull_carries_all_fuel_fields(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session)
    version = (await a.get(f"/api/trips/{t}")).json()["version"]
    r = await push(
        a,
        trip_change(
            t,
            version,
            vehicle_profile="car",
            fuel_consumption_per_100="6.5",
            fuel_price="1.789",
            fuel_price_currency="USD",
            fuel_price_trip="99",
            fuel_price_rate_date="2020-01-01",
        ),
    )
    assert r.status_code == 200, r.text
    assert r.json()["results"][0]["status"] == "applied", r.text
    row = next(x for x in (await pull(a))["trips"] if x["id"] == t)
    assert Decimal(row["fuel_consumption_per_100"]) == Decimal("6.5")
    assert Decimal(row["fuel_price"]) == Decimal("1.789")
    assert row["fuel_price_currency"] == "USD"
    assert Decimal(row["fuel_price_trip"]) == USD_ON_EUR_TRIP
    assert row["fuel_price_rate_date"] == RATE_DATE.isoformat()


async def test_older_sync_payload_without_fuel_fields_still_works(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, t = await _trip(make_actor, db_session)
    await a.patch(f"/api/trips/{t}", {"fuel_price": "1.789", "fuel_price_currency": "USD"})
    version = (await a.get(f"/api/trips/{t}")).json()["version"]
    r = await push(a, trip_change(t, version, vehicle_profile="car", title="Renamed"))
    assert r.json()["results"][0]["status"] == "applied", r.text
    row = next(x for x in (await pull(a))["trips"] if x["id"] == t)
    assert row["title"] == "Renamed"
    assert Decimal(row["fuel_price_trip"]) == USD_ON_EUR_TRIP
    # a brand-new trip created without fuel fields
    new = _id()
    assert (await push(a, trip_change(new))).json()["results"][0]["status"] == "applied"
    row = next(x for x in (await pull(a))["trips"] if x["id"] == new)
    assert row["fuel_price"] is None
