"""trips tables: trips, trip_members, places, days, stops

Revision ID: 0003
Revises: 0002
Create Date: 2026-11-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0003"
down_revision: str | None = "0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


class Geography(sa.types.UserDefinedType):  # type: ignore[type-arg]
    """geography(Point, 4326), frozen here so the migration doesn't depend on app code."""

    cache_ok = True

    def get_col_spec(self, **kw: object) -> str:
        return "geography(Point, 4326)"


_TS = sa.DateTime(timezone=True)


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


def _sync_columns() -> list[sa.Column]:  # type: ignore[type-arg]
    return [
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
    ]


def upgrade() -> None:
    op.create_table(
        "trips",
        *_sync_columns(),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("start_date", sa.Date(), nullable=True),
        sa.Column("end_date", sa.Date(), nullable=True),
        sa.Column("travel_style", sa.String(20), nullable=False),
        sa.Column("vehicle_profile", sa.String(20), nullable=True),
        sa.Column("max_drive_minutes_per_day", sa.Integer(), nullable=True),
        sa.Column("ev_range_km", sa.Integer(), nullable=True),
        sa.Column("daily_budget_minor", sa.Integer(), nullable=True),
        sa.Column("daily_budget_currency", sa.String(3), nullable=True),
        sa.Column("cover_image_url", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_trips"),
        sa.CheckConstraint(
            _in("travel_style", ("road_trip", "backpacking")), name="ck_trips_travel_style"
        ),
        sa.CheckConstraint(
            "vehicle_profile IS NULL OR "
            + _in("vehicle_profile", ("car", "camper", "ev", "motorbike")),
            name="ck_trips_vehicle_profile",
        ),
        sa.CheckConstraint(
            "max_drive_minutes_per_day IS NULL OR max_drive_minutes_per_day >= 0",
            name="ck_trips_max_drive_minutes_per_day",
        ),
        sa.CheckConstraint("ev_range_km IS NULL OR ev_range_km >= 0", name="ck_trips_ev_range_km"),
        sa.CheckConstraint(
            "daily_budget_minor IS NULL OR daily_budget_minor >= 0",
            name="ck_trips_daily_budget_minor",
        ),
    )
    op.create_table(
        "trip_members",
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("role", sa.String(10), nullable=False),
        sa.PrimaryKeyConstraint("trip_id", "user_id", name="pk_trip_members"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_trip_members_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name="fk_trip_members_user_id_users", ondelete="CASCADE"
        ),
        sa.CheckConstraint(_in("role", ("owner", "editor", "viewer")), name="ck_trip_members_role"),
    )
    op.create_index("ix_trip_members_user_id", "trip_members", ["user_id"])
    op.create_table(
        "places",
        *_sync_columns(),
        sa.Column("name", sa.String(300), nullable=False),
        sa.Column("location", Geography(), nullable=False),
        sa.Column("address", sa.Text(), nullable=True),
        sa.Column("country_code", sa.String(2), nullable=False),
        sa.Column("timezone", sa.String(64), nullable=False),
        sa.Column("category", sa.String(50), nullable=True),
        sa.Column("external_ref", sa.String(100), nullable=True),
        sa.Column("opening_hours", sa.Text(), nullable=True),
        sa.Column("price_hint_minor", sa.Integer(), nullable=True),
        sa.Column("price_hint_currency", sa.String(3), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_places"),
        sa.UniqueConstraint("external_ref", name="uq_places_external_ref"),
        sa.CheckConstraint(
            "price_hint_minor IS NULL OR price_hint_minor >= 0", name="ck_places_price_hint"
        ),
    )
    op.create_index("ix_places_location", "places", ["location"], postgresql_using="gist")
    op.create_table(
        "days",
        *_sync_columns(),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(200), nullable=True),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column("overnight_stop_id", sa.Uuid(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_days"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_days_trip_id_trips", ondelete="CASCADE"
        ),
        sa.CheckConstraint("position >= 0", name="ck_days_position"),
    )
    op.create_index("ix_days_trip_id", "days", ["trip_id"])
    op.create_index(
        "uq_days_trip_id_position",
        "days",
        ["trip_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
    op.create_table(
        "stops",
        *_sync_columns(),
        sa.Column("day_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("place_id", sa.Uuid(), nullable=False),
        sa.Column("kind", sa.String(20), server_default="other", nullable=False),
        sa.Column("planned_arrival", sa.Time(), nullable=True),
        sa.Column("planned_departure", sa.Time(), nullable=True),
        sa.Column("duration_minutes", sa.Integer(), nullable=True),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column("source", sa.String(10), server_default="manual", nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_stops"),
        sa.ForeignKeyConstraint(
            ["day_id"], ["days.id"], name="fk_stops_day_id_days", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["place_id"], ["places.id"], name="fk_stops_place_id_places"),
        sa.CheckConstraint("position >= 0", name="ck_stops_position"),
        sa.CheckConstraint(
            _in("kind", ("sight", "food", "sleep", "fuel", "charging", "transport", "other")),
            name="ck_stops_kind",
        ),
        sa.CheckConstraint(_in("source", ("manual", "ai", "import")), name="ck_stops_source"),
        sa.CheckConstraint(
            "duration_minutes IS NULL OR duration_minutes >= 0", name="ck_stops_duration_minutes"
        ),
    )
    op.create_index("ix_stops_day_id", "stops", ["day_id"])
    op.create_index("ix_stops_place_id", "stops", ["place_id"])
    op.create_index(
        "uq_stops_day_id_position",
        "stops",
        ["day_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
    op.create_foreign_key(
        "fk_days_overnight_stop_id_stops",
        "days",
        "stops",
        ["overnight_stop_id"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint("fk_days_overnight_stop_id_stops", "days", type_="foreignkey")
    op.drop_table("stops")
    op.drop_table("days")
    op.drop_table("places")
    op.drop_table("trip_members")
    op.drop_table("trips")
