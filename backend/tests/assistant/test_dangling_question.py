"""The visibility rule shared with the chat sheet's `toItems` (ChatSheet.visibility.test.tsx pins
the same cases): a change on one side must fail a test."""

import uuid
from typing import Any

import pytest

from rumbo.assistant.chat import _dangling_question
from rumbo.assistant.models import ChatMessage

Q = "where to eat?"


def _msg(role: str, content: list[dict[str, Any]], proposal: dict[str, Any] | None = None):  # type: ignore[no-untyped-def]
    return ChatMessage(id=uuid.uuid4(), role=role, content=content, proposal=proposal)


def _text(t: str) -> list[dict[str, Any]]:
    return [{"type": "text", "text": t}]


USE = [{"type": "tool_use", "id": "t1", "name": "search_places", "input": {}}]
RESULT = [{"type": "tool_result", "tool_use_id": "t1", "content": "<tool_data>{}</tool_data>"}]
PROPOSAL = {"summary": "Do it", "ops": [], "display": []}


@pytest.mark.parametrize(
    ("name", "after", "reused"),
    [
        ("nothing after", [], True),
        ("tool-only assistant row and its result", [("assistant", USE), ("tool", RESULT)], True),
        (
            "assistant row with whitespace-only text",
            [("assistant", _text(" \n ")), ("tool", RESULT)],
            True,
        ),
        (
            # places and travel results are computed for a reply with text, never alone: a row
            # that has neither text nor proposal is hidden whatever it would carry
            "tool-free assistant row without text (only places/travel_results would sit on it)",
            [("assistant", [{"type": "thinking", "text": "x", "signature": "s"}])],
            True,
        ),
        (
            "assistant row with text",
            [("assistant", USE + _text("Let me look")), ("tool", RESULT)],
            False,
        ),
        (
            "final reply",
            [("assistant", USE), ("tool", RESULT), ("assistant", _text("Try Cafe X"))],
            False,
        ),
    ],
)
def test_question_is_reused_only_when_nothing_visible_follows(name, after, reused) -> None:  # type: ignore[no-untyped-def]
    stored = [_msg("user", _text(Q)), *[_msg(r, c) for r, c in after]]
    assert (_dangling_question(stored, Q) == 0) is reused, name


def test_proposal_row_is_visible_even_without_text() -> None:
    stored = [_msg("user", _text(Q)), _msg("assistant", USE, PROPOSAL), _msg("tool", RESULT)]
    assert _dangling_question(stored, Q) is None


def test_question_is_not_reused_for_other_text_or_an_earlier_user_message() -> None:
    stored = [_msg("user", _text(Q))]
    assert _dangling_question(stored, "something else") is None
    assert _dangling_question([*stored, _msg("user", _text("later"))], Q) is None
