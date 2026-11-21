import uuid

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
