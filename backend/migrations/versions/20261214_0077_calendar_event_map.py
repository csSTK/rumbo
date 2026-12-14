"""Calendar sync: calendar_event_map (events Rumbo created in a linked calendar)

Revision ID: 0077
Revises: 0076
Create Date: 2026-12-14
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0077"
down_revision: str | None = "0076"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "calendar_event_map",
        sa.Column("link_id", sa.Uuid(), nullable=False),
        sa.Column("subject_kind", sa.String(length=16), nullable=False),
        sa.Column("subject_id", sa.Uuid(), nullable=False),
        sa.Column("rumbo_id", sa.Text(), nullable=False),
        sa.Column("remote_id", sa.Text(), nullable=False),
        sa.Column("remote_etag", sa.Text(), nullable=True),
        sa.Column("content_hash", sa.String(length=64), nullable=False),
        sa.Column("pushed_version", sa.Integer(), nullable=True),
        sa.Column("pushed_start", sa.DateTime(timezone=True), nullable=True),
        sa.Column("pushed_end", sa.DateTime(timezone=True), nullable=True),
        sa.Column("pushed_tz", sa.Text(), nullable=True),
        sa.Column("state", sa.String(length=16), server_default="synced", nullable=False),
        sa.Column("note_code", sa.String(length=24), nullable=True),
        sa.Column("note_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "subject_kind IN ('day', 'stop', 'booking', 'lodging_in', 'lodging_out')",
            name=op.f("ck_calendar_event_map_subject_kind"),
        ),
        sa.CheckConstraint(
            "state IN ('synced', 'pending_removal', 'delete_remote')",
            name=op.f("ck_calendar_event_map_state"),
        ),
        sa.CheckConstraint(
            "note_code IS NULL OR note_code IN "
            "('readonly_reverted', 'other_date_reverted', 'viewer_reverted')",
            name=op.f("ck_calendar_event_map_note_code"),
        ),
        sa.ForeignKeyConstraint(
            ["link_id"],
            ["trip_calendar_links.id"],
            name="fk_calendar_event_map_link_id_trip_calendar_links",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_calendar_event_map")),
        sa.UniqueConstraint("link_id", "rumbo_id", name="uq_calendar_event_map_link_id_rumbo_id"),
    )
    op.create_index(
        "ix_calendar_event_map_link_id_state", "calendar_event_map", ["link_id", "state"]
    )


def downgrade() -> None:
    op.drop_index("ix_calendar_event_map_link_id_state", table_name="calendar_event_map")
    op.drop_table("calendar_event_map")
