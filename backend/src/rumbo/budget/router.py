import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.budget import service
from rumbo.budget.fx import get_rate_source
from rumbo.budget.schemas import Category, ExpenseCreate, ExpenseOut, ExpenseUpdate
from rumbo.common.db import get_session
from rumbo.integrations.fx import RateSource
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}/expenses", tags=["budget"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
Rates = Annotated[RateSource, Depends(get_rate_source)]


@router.get("")
async def list_expenses(
    trip_id: uuid.UUID,
    access: AnyMember,
    db: Db,
    day_id: uuid.UUID | None = None,
    category: Annotated[Category | None, Query()] = None,
) -> list[ExpenseOut]:
    return await service.list_expenses(db, access.trip.id, day_id, category)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_expense(
    trip_id: uuid.UUID, body: ExpenseCreate, access: Editor, db: Db, rates: Rates
) -> ExpenseOut:
    return await service.create_expense(db, access, body, rates)


@router.get("/{expense_id}")
async def get_expense(
    trip_id: uuid.UUID, expense_id: uuid.UUID, access: AnyMember, db: Db
) -> ExpenseOut:
    return await service.get_expense(db, access.trip.id, expense_id)


@router.patch("/{expense_id}")
async def update_expense(
    trip_id: uuid.UUID,
    expense_id: uuid.UUID,
    body: ExpenseUpdate,
    access: Editor,
    db: Db,
    rates: Rates,
) -> ExpenseOut:
    return await service.update_expense(db, access, expense_id, body, rates)


@router.delete("/{expense_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_expense(
    trip_id: uuid.UUID, expense_id: uuid.UUID, access: Editor, db: Db
) -> Response:
    await service.delete_expense(db, access, expense_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
