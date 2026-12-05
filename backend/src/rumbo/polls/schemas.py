import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from rumbo.trips.itinerary_schemas import PlaceBrief

Question = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
MAX_OPTIONS = 10
PollStatus = Literal["open", "closed"]


class PollCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: Question
    day_id: uuid.UUID | None = None
    # 2..10 distinct places; uniqueness and existence are checked in the service (422)
    place_ids: Annotated[list[uuid.UUID], Field(min_length=2, max_length=MAX_OPTIONS)]


class VoteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    option_id: uuid.UUID


class CloseRequest(BaseModel):
    """`add_winner_to_day` needs a day (the poll's own or `day_id`). On a tie (or no votes)
    the caller must name the winner with `option_id`, otherwise the close is 409."""

    model_config = ConfigDict(extra="forbid")

    add_winner_to_day: bool = False
    day_id: uuid.UUID | None = None
    option_id: uuid.UUID | None = None


class PollOptionOut(BaseModel):
    id: uuid.UUID
    place: PlaceBrief
    votes: int
    # The place was deleted from the trip after the poll was made: votes stay, no new ones.
    unavailable: bool = False


class PollOut(BaseModel):
    id: uuid.UUID
    trip_id: uuid.UUID
    day_id: uuid.UUID | None
    question: str
    status: PollStatus
    created_by_user_id: uuid.UUID | None
    created_at: datetime
    options: list[PollOptionOut]
    total_votes: int
    my_vote_option_id: uuid.UUID | None
