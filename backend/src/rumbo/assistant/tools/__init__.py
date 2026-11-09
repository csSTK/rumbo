"""Trip-scoped tools for the AI chat (see docs/AI_FLOW.md section 5)."""

from rumbo.assistant.tools.base import Tool, ToolContext, ToolError, ToolResult
from rumbo.assistant.tools.registry import run_tool, specs_for_role, tools_for_role

__all__ = [
    "Tool",
    "ToolContext",
    "ToolError",
    "ToolResult",
    "run_tool",
    "specs_for_role",
    "tools_for_role",
]
