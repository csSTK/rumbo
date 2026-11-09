import uuid

from pydantic import BaseModel

from rumbo.planner.feasibility import Code, Severity


class IssueOut(BaseModel):
    severity: Severity
    day_id: uuid.UUID | None
    stop_id: uuid.UUID | None
    code: Code
    message: str
