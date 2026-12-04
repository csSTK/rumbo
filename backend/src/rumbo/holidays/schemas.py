import datetime as dt
import uuid

from pydantic import BaseModel, ConfigDict


class HolidayOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    date: dt.date
    local_name: str
    name: str


class HolidayNameOut(BaseModel):
    local_name: str
    name: str


class DayHolidaysOut(BaseModel):
    day_id: uuid.UUID
    date: dt.date
    country: str
    holidays: list[HolidayNameOut]
