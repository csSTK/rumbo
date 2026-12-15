import json
import uuid
from pathlib import Path

import pytest

from rumbo.checklist.categories import PRESET_CATEGORIES, normalize_category
from rumbo.checklist.schemas import ChecklistItemCreate, ChecklistItemUpdate


def test_preset_keys_are_ordered_and_complete() -> None:
    assert PRESET_CATEGORIES == (
        "clothes", "toiletries", "health", "documents", "electronics", "going_out",
        "outdoor", "camping", "kitchen", "kids", "misc",
    )  # fmt: skip


@pytest.mark.parametrize(
    ("raw", "key"),
    [
        ("Clothes", "clothes"),
        ("Kleidung", "clothes"),
        ("  KLEIDUNG  ", "clothes"),
        ("clothes", "clothes"),
        ("Going out", "going_out"),
        ("Ausgehen", "going_out"),
        ("Küche", "kitchen"),
        ("Documents", "documents"),
        ("Dokumente", "documents"),
        ("Elektronik", "electronics"),
        ("Sonstiges", "misc"),
    ],
)
def test_known_labels_map_to_keys(raw: str, key: str) -> None:
    assert normalize_category(raw) == key


def test_custom_text_is_kept_trimmed() -> None:
    assert normalize_category("  Surf gear ") == "Surf gear"


def test_null_stays_null() -> None:
    assert normalize_category(None) is None


def test_create_and_update_schemas_normalize() -> None:
    assert ChecklistItemCreate(title="x", category="Kleidung").category == "clothes"
    assert ChecklistItemUpdate(category=" Toiletries ").category == "toiletries"
    assert ChecklistItemCreate(title="x", category="Surf gear").category == "Surf gear"


async def test_preset_keys_endpoint_lists_keys_for_a_member(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.helpers.sync import _two_user_trip

    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    res = await a.get(f"/api/trips/{t}/checklist/categories")
    assert res.status_code == 200
    assert res.json()["keys"] == list(PRESET_CATEGORIES)
    assert (await a.get(f"/api/trips/{uuid.uuid4()}/checklist/categories")).status_code == 404


_FIXTURE: dict[str, str] = json.loads(
    (Path(__file__).parent / "category_labels.json").read_text("utf8")
)


@pytest.mark.parametrize(("label", "key"), sorted(_FIXTURE.items()))
def test_fixture_labels_map_to_keys_in_all_languages(label: str, key: str) -> None:
    assert normalize_category(label) == key
    assert normalize_category(f"  {label.upper()} ") == key


def test_fixture_covers_every_preset_in_en_de_es_fr() -> None:
    assert set(_FIXTURE.values()) == set(PRESET_CATEGORIES)


@pytest.mark.parametrize("custom", ["Ropa interior", "Sac de couchage", "Surf gear", ""])
def test_unknown_es_fr_text_stays_custom(custom: str) -> None:
    assert normalize_category(custom) == custom
