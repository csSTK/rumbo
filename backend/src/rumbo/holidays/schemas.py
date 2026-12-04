import datetime as dt

from pydantic import BaseModel, ConfigDict


class HolidayOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    date: dt.date
    local_name: str
    name: str
