"""Shared ordering helpers for the trip position services (itinerary, stays, checklist, wishlist).

`PARK` is the offset rows are moved to before they take their final position, so the partial
unique indexes on `position` never see a transient duplicate.
"""

from typing import Any

from fastapi import HTTPException, status

PARK = 1_000_000


def conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


def invalid(message: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, message)


def insert_at(items: list[Any], item: Any, position: int | None) -> None:
    items.insert(len(items) if position is None else min(position, len(items)), item)
