"""The chat guidance for building the trip skeleton: stays and transport before the days.
Whether a real model follows it is not tested."""

from rumbo.assistant.prompts import SYSTEM_PROMPT
from rumbo.assistant.tools.proposals import PROPOSAL_TOOLS


def _description(name: str) -> str:
    return next(t.description for t in PROPOSAL_TOOLS if t.name == name)


def test_prompt_describes_add_transport_and_the_skeleton_first_rule() -> None:
    text = " ".join(SYSTEM_PROMPT.split())
    assert "add_transport" in text
    assert "skeleton" in text
    assert "Build the skeleton first" in text and "only after the user confirmed it" in text
    assert "together with add_transport ops and no day-level ops" in text
    assert "all the day-level edits" in text


def test_prompt_calls_chosen_times_estimates_and_offers_stays_from_day_titles() -> None:
    text = " ".join(SYSTEM_PROMPT.split())
    assert "estimate" in text and "estimated" in text
    assert "day titles" in text and "no stays" in text


def test_propose_changes_schema_names_both_skeleton_ops() -> None:
    desc = _description("propose_changes")
    assert "add_stay" in desc and "add_transport" in desc
    assert "after the user confirmed" in desc
