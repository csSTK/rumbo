import uuid
from typing import Any

from sqlalchemy import CheckConstraint, ForeignKey, Index, Text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin

RUN_KINDS = ("draft", "feasibility", "reflow", "import")
RUN_STATUSES = ("running", "proposed", "applied", "discarded", "failed")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class PlannerRun(IdTimestampMixin, Base):
    """An AI planner run on a trip. Its `proposal` only becomes days and stops when applied.
    Not synced (online-only). `applied_days` holds the proposal day indexes already applied."""

    __tablename__ = "planner_runs"
    __table_args__ = (
        Index("ix_planner_runs_trip_id_created_at", "trip_id", "created_at"),
        CheckConstraint(_in("kind", RUN_KINDS), name="kind"),
        CheckConstraint(_in("status", RUN_STATUSES), name="status"),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("trips.id", ondelete="CASCADE"))
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), default=None
    )
    day_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("days.id", ondelete="SET NULL"), default=None
    )  # reflow runs: the day being fixed
    kind: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(Text, default="running")
    prompt: Mapped[str] = mapped_column(Text)
    proposal: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), default=None)
    model: Mapped[str | None] = mapped_column(Text, default=None)
    error: Mapped[str | None] = mapped_column(Text, default=None)
    error_code: Mapped[str | None] = mapped_column(Text, default=None)
    applied_days: Mapped[list[int]] = mapped_column(JSONB, default=list)
