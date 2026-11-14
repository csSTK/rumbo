"""journal_entries, journal_photos and trip_tracks (trip story: per-day notes, photos, GPX track)

Revision ID: 0031
Revises: 0030
Create Date: 2026-11-14
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0031"
down_revision: str | None = "0030"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


class GeographyLine(sa.types.UserDefinedType):  # type: ignore[type-arg]
    """geography(LineString, 4326), frozen here so the migration doesn't depend on app code."""

    cache_ok = True

    def get_col_spec(self, **kw: object) -> str:
        return "geography(LineString, 4326)"


def _timestamps() -> list[sa.Column]:
    return [
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
    ]


def upgrade() -> None:
    op.create_table(
        "journal_entries",
        *_timestamps(),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("day_id", sa.Uuid(), nullable=False),
        sa.Column("author_user_id", sa.Uuid(), nullable=True),
        sa.Column("text", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_journal_entries"),
        sa.ForeignKeyConstraint(
            ["day_id"], ["days.id"], name="fk_journal_entries_day_id_days", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["author_user_id"],
            ["users.id"],
            name="fk_journal_entries_author_user_id_users",
            ondelete="SET NULL",
        ),
    )
    op.create_index("ix_journal_entries_day_id", "journal_entries", ["day_id"])

    op.create_table(
        "journal_photos",
        *_timestamps(),
        sa.Column("day_id", sa.Uuid(), nullable=False),
        sa.Column("uploader_user_id", sa.Uuid(), nullable=True),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column("thumb_key", sa.Text(), nullable=False),
        sa.Column("width", sa.Integer(), nullable=False),
        sa.Column("height", sa.Integer(), nullable=False),
        sa.Column("taken_at", _TS, nullable=True),
        sa.Column("caption", sa.Text(), nullable=True),
        sa.Column("content_type", sa.String(length=50), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_journal_photos"),
        sa.ForeignKeyConstraint(
            ["day_id"], ["days.id"], name="fk_journal_photos_day_id_days", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["uploader_user_id"],
            ["users.id"],
            name="fk_journal_photos_uploader_user_id_users",
            ondelete="SET NULL",
        ),
        sa.UniqueConstraint("storage_key", name="uq_journal_photos_storage_key"),
        sa.UniqueConstraint("thumb_key", name="uq_journal_photos_thumb_key"),
        # Short names: the naming convention adds the ck_journal_photos_ prefix.
        sa.CheckConstraint(
            "content_type IN ('image/jpeg', 'image/png', 'image/webp')", name="content_type"
        ),
        sa.CheckConstraint("width > 0", name="width_positive"),
        sa.CheckConstraint("height > 0", name="height_positive"),
    )
    op.create_index("ix_journal_photos_day_id", "journal_photos", ["day_id"])

    op.create_table(
        "trip_tracks",
        *_timestamps(),
        sa.Column("day_id", sa.Uuid(), nullable=False),
        sa.Column(
            "geometry",
            GeographyLine(),
            nullable=False,
        ),
        sa.Column("point_count", sa.Integer(), nullable=False),
        sa.Column("source", sa.String(length=10), server_default="gpx", nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_trip_tracks"),
        sa.ForeignKeyConstraint(
            ["day_id"], ["days.id"], name="fk_trip_tracks_day_id_days", ondelete="CASCADE"
        ),
        sa.UniqueConstraint("day_id", name="uq_trip_tracks_day_id"),
        sa.CheckConstraint("source IN ('gpx')", name="source"),
        sa.CheckConstraint("point_count >= 2", name="point_count"),
    )


def downgrade() -> None:
    op.drop_table("trip_tracks")
    op.drop_index("ix_journal_photos_day_id", table_name="journal_photos")
    op.drop_table("journal_photos")
    op.drop_index("ix_journal_entries_day_id", table_name="journal_entries")
    op.drop_table("journal_entries")
