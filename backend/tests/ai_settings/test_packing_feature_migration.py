"""Migration 0082: ai_usage.feature accepts 'packing' (packing suggestions have their own key).

Downgrade maps 'packing' rows back to 'hints' (the key they were metered under before), so no
usage is lost. Rows recorded as 'hints' for packing before 0082 stay 'hints'.
"""

import uuid

import pytest
from alembic import command
from sqlalchemy.exc import IntegrityError

from rumbo.ai_settings.models import FEATURES
from tests.ai_settings.test_ai_usage_feature_migrations import (
    _assert_rejected,
    _config,
    _insert_usage,
    _insert_user,
    _new_db_url,
    _usage_count,
)

BEFORE_0082 = "0081"
AFTER_0082 = "0082"


def test_packing_is_a_known_feature() -> None:
    assert "packing" in FEATURES


def test_0082_accepts_packing_and_keeps_existing_rows(database_url: str) -> None:
    url = _new_db_url(database_url)
    user = uuid.uuid4()
    config = _config(url)
    command.upgrade(config, BEFORE_0082)
    _insert_user(url, user)
    _insert_usage(url, user, "hints")
    with pytest.raises(IntegrityError):
        _insert_usage(url, user, "packing")

    command.upgrade(config, AFTER_0082)

    _insert_usage(url, user, "packing")
    assert _usage_count(url, "packing") == 1
    assert _usage_count(url, "hints") == 1


def test_0082_downgrade_maps_packing_rows_to_hints_and_restores_constraint(
    database_url: str,
) -> None:
    url = _new_db_url(database_url)
    user = uuid.uuid4()
    config = _config(url)
    command.upgrade(config, AFTER_0082)
    _insert_user(url, user)
    _insert_usage(url, user, "packing")
    _insert_usage(url, user, "hints")
    _insert_usage(url, user, "import")

    command.downgrade(config, BEFORE_0082)

    assert _usage_count(url, "packing") == 0
    assert _usage_count(url, "hints") == 2
    assert _usage_count(url, "import") == 1
    _assert_rejected(url, user, "packing")
