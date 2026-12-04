"""Public holiday cache: one fetch row per country and year, and the holidays it returned.

Not trip data: no trip or user foreign keys, never synced. `holiday_fetches` records when a country
and year were last fetched (the unique key makes a second fetch an upsert target); `public_holidays`
holds the rows. A holiday is unique per country, date and local name, so two holidays on one day
with different names both fit.
"""

import datetime as dt
import uuid

from sqlalchemy import CHAR, DateTime, Index, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base


class HolidayFetch(Base):
    __tablename__ = "holiday_fetches"
    __table_args__ = (UniqueConstraint("country", "year", name="uq_holiday_fetches_country_year"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    country: Mapped[str] = mapped_column(CHAR(2))
    year: Mapped[int] = mapped_column(Integer)
    fetched_at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True))


class PublicHoliday(Base):
    __tablename__ = "public_holidays"
    __table_args__ = (
        UniqueConstraint(
            "country", "date", "local_name", name="uq_public_holidays_country_date_local_name"
        ),
        Index("ix_public_holidays_country_date", "country", "date"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    country: Mapped[str] = mapped_column(CHAR(2))
    year: Mapped[int] = mapped_column(Integer)
    date: Mapped[dt.date]
    local_name: Mapped[str] = mapped_column(String(120))
    name: Mapped[str] = mapped_column(String(120))
