import uuid

from sqlalchemy import (
    CheckConstraint,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin

POLL_STATUSES = ("open", "closed")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class Poll(IdTimestampMixin, Base):
    """A group vote on stop options for a trip, optionally for one day. Deleted with its trip;
    kept but unlinked when its day is deleted; kept without creator when the creator is removed."""

    __tablename__ = "polls"
    __table_args__ = (
        Index("ix_polls_trip_id", "trip_id"),
        CheckConstraint(_in("status", POLL_STATUSES), name="status"),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("trips.id", ondelete="CASCADE"))
    day_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("days.id", ondelete="SET NULL"), default=None
    )
    created_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), default=None
    )
    question: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(Text, default="open", server_default="open")


class PollOption(IdTimestampMixin, Base):
    """A candidate place in a poll. Deleted with its poll. The `(id, poll_id)` unique key is the
    target of poll_votes' composite FK."""

    __tablename__ = "poll_options"
    __table_args__ = (
        UniqueConstraint("id", "poll_id", name="uq_poll_options_id_poll_id"),
        Index("ix_poll_options_poll_id", "poll_id"),
    )

    poll_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("polls.id", ondelete="CASCADE"))
    place_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("places.id"), index=True)
    # 0-based order the user entered the options in; options created together share created_at.
    position: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


class PollVote(IdTimestampMixin, Base):
    """One user's vote in a poll. The composite FK `(option_id, poll_id)` onto poll_options means
    a vote can only name an option of its own poll. One vote per user per poll."""

    __tablename__ = "poll_votes"
    __table_args__ = (
        ForeignKeyConstraint(
            ["option_id", "poll_id"],
            ["poll_options.id", "poll_options.poll_id"],
            name="fk_poll_votes_option_in_poll",
            ondelete="CASCADE",
        ),
        UniqueConstraint("poll_id", "user_id", name="uq_poll_votes_poll_id_user_id"),
    )

    poll_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("polls.id", ondelete="CASCADE"))
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    option_id: Mapped[uuid.UUID] = mapped_column()
