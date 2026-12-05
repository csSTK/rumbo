import json

from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        if block and not block.startswith(":"):
            name, data = block.split("\n", 1)
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def test_a_four_day_request_fits_the_caps(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    """get_day x4, get_weather and run_feasibility in one round, propose_changes in the next,
    then the answer: 7 tool runs in 3 model calls, inside MAX_ITERATIONS / MAX_TOOL_CALLS."""
    a, _tid, d1, d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [
        reply(
            "checking",
            tool("get_day", "d1", day_id=d1["id"]),
            tool("get_day", "d2", day_id=d2["id"]),
            tool("get_day", "d3", day_id=d1["id"]),
            tool("get_day", "d4", day_id=d2["id"]),
            tool("get_weather", "w", day_id=d1["id"]),
            tool("run_feasibility", "f"),
        ),
        reply(
            "proposing",
            tool(
                "propose_changes",
                "p",
                summary="Rename",
                ops=[{"op": "rename_day", "day_id": d1["id"], "title": "New"}],
            ),
        ),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "plan four days"))
    assert events[-1][0] == "done" and not events[-1][1].get("limit_reached")
    finished = {d["id"]: d["status"] for e, d in events if e == "tool" and d["status"] != "running"}
    assert len(finished) == 7
    assert finished["p"] == "done" and finished["f"] == "done"
    assert all(finished[f"d{i}"] == "done" for i in range(1, 5))
    assert any(e == "proposal" for e, _ in events)
    assert len(llm.requests) == 3
