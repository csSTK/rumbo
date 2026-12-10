"""Tool registry: which tools a role gets and how a model call is run safely."""

from typing import Any

from pydantic import ValidationError

from rumbo.assistant.tools.base import Tool, ToolContext, ToolError, ToolResult, compact
from rumbo.assistant.tools.bookings import BOOKINGS_TOOLS
from rumbo.assistant.tools.budget import BUDGET_TOOLS
from rumbo.assistant.tools.proposals import PROPOSAL_TOOLS
from rumbo.assistant.tools.read import READ_TOOLS
from rumbo.assistant.tools.travel import TRAVEL_TOOLS
from rumbo.assistant.tools.weather import WEATHER_TOOLS
from rumbo.integrations.llm.types import ToolSpec

ALL_TOOLS: tuple[Tool, ...] = (
    *READ_TOOLS,
    *WEATHER_TOOLS,
    *TRAVEL_TOOLS,
    *BOOKINGS_TOOLS,
    *BUDGET_TOOLS,
    *PROPOSAL_TOOLS,
)
_BY_NAME = {t.name: t for t in ALL_TOOLS}


def tools_for_role(role: str) -> list[Tool]:
    """Viewers get the read tools; editors and owners also the proposal tools."""
    return [t for t in ALL_TOOLS if t.allowed_for(role)]


def specs_for_role(role: str) -> list[ToolSpec]:
    return [t.spec() for t in tools_for_role(role)]


def _error(message: str) -> ToolResult:
    return ToolResult(content=message, is_error=True)


def _validation_message(exc: ValidationError) -> str:
    parts = [
        f"{'.'.join(str(p) for p in e['loc']) or 'input'}: {e['msg']}" for e in exc.errors()[:5]
    ]
    return "Invalid arguments: " + "; ".join(parts)


async def run_tool(ctx: ToolContext, name: str, raw_input: Any) -> ToolResult:
    """Run one model tool call. Unknown tools, forbidden tools and bad input come back as tool
    errors for the model, never as exceptions."""
    tool = _BY_NAME.get(name) if isinstance(name, str) else None
    if tool is None:
        return _error("Unknown tool.")
    if not tool.allowed_for(ctx.role):
        return _error("Your role on this trip does not allow this tool.")
    if not isinstance(raw_input, dict):
        return _error("Invalid arguments: input must be a JSON object.")
    try:
        args = tool.args.model_validate(raw_input)
        out = await tool.handler(ctx, args)
    except ValidationError as exc:
        return _error(_validation_message(exc))
    except ToolError as exc:
        return _error(str(exc))
    return ToolResult(content=compact(out.data), proposal=out.proposal)
