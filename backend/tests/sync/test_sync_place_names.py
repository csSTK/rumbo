"""Place names pushed over sync are cleaned like wishlist text; a retried push stays a no-op."""

import pytest

from rumbo.integrations.geocoding import GeocodedPlace
from tests.helpers.sync import _id, place_change, push

DIRTY = "Ca\u202ebo da\u200b Roca\x07"


async def test_push_cleans_the_place_name(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    res = (await push(a, place_change(_id(), name=DIRTY))).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["name"] == "Cabo da Roca"


async def test_retried_create_with_a_dirty_name_is_a_noop(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    pid = _id()
    first = (await push(a, place_change(pid, name=DIRTY))).json()["results"][0]
    again = (await push(a, place_change(pid, name=DIRTY))).json()["results"][0]
    assert again["status"] == "applied", again
    assert again["row"]["version"] == first["row"]["version"]
    clash = (await push(a, place_change(pid, name="Other"))).json()["results"][0]
    assert clash["status"] == "rejected", clash


async def test_invisible_characters_do_not_count_toward_the_length(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    name = "x" * 300 + "\u200b" * 50
    res = (await push(a, place_change(_id(), name=name))).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["name"] == "x" * 300


async def test_a_name_that_is_empty_after_cleaning_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    res = (await push(a, place_change(_id(), name="\u202e\u200b \x07"))).json()["results"][0]
    assert res["status"] == "rejected", res


async def test_push_cleans_address_and_category(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    data = {"address": "Rua\u202e A\u200b 1\x07", "category": "vi\u200bew"}
    res = (await push(a, place_change(_id(), **data))).json()["results"][0]
    assert res["status"] == "applied", res
    assert (res["row"]["address"], res["row"]["category"]) == ("Rua A 1", "view")


async def test_retried_create_with_dirty_address_is_a_noop_and_empty_means_none(  # type: ignore[no-untyped-def]
    make_actor,
) -> None:
    a = await make_actor("a@example.com")
    pid = _id()
    data = {"address": "Rua\u202e A", "category": "vi\u200bew"}
    first = (await push(a, place_change(pid, **data))).json()["results"][0]
    again = (await push(a, place_change(pid, **data))).json()["results"][0]
    assert again["status"] == "applied", again
    assert again["row"]["version"] == first["row"]["version"]
    blank = (await push(a, place_change(_id(), address="\u202e\u200b"))).json()["results"][0]
    assert blank["status"] == "applied" and blank["row"]["address"] is None, blank


async def test_address_length_counts_after_cleaning(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    res = (await push(a, place_change(_id(), address="x" * 2000 + "\u200b" * 20))).json()[
        "results"
    ][0]
    assert res["status"] == "applied", res


@pytest.mark.parametrize(
    "name",
    [
        "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645",  # Persian with ZWNJ
        "\u0915\u094d\u200d\u0937",  # Devanagari with ZWJ
        "\U0001f468\u200d\U0001f469\u200d\U0001f467",  # emoji ZWJ sequence
    ],
)
async def test_zwnj_and_zwj_stay_in_place_names(make_actor, name: str) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    res = (await push(a, place_change(_id(), name=name))).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["name"] == name
    g = GeocodedPlace(name, 0, 0, None, "PT", "Europe/Lisbon", None, "x:zw")
    assert g.name == name
