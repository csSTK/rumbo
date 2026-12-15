"""group invite links: trip_invite_links, trip_members.joined_via_link_id, member_joined kind

Revision ID: 0071
Revises: 0070
Create Date: 2026-12-10
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0071"
down_revision: str | None = "0070"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_OLD_KINDS = (
    "transport_delay",
    "transport_cancelled",
    "platform_change",
    "connection_at_risk",
    "booking_imported",
    "settle_up",
    "document_expiring",
    "poll_closed",
    "trip_invite",
    "poll_started",
    "check_in",
    "time_to_leave",
    "lodging_check_out",
)


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


def _set_kind_check(kinds: tuple[str, ...]) -> None:
    op.drop_constraint("kind", "notifications", type_="check")
    op.create_check_constraint("kind", "notifications", _in("kind", kinds))


def upgrade() -> None:
    _set_kind_check((*_OLD_KINDS, "member_joined"))
    op.create_table(
        "trip_invite_links",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("role", sa.Text(), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("created_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("expires_at", postgresql.TIMESTAMP(timezone=True), nullable=False),
        sa.Column("max_uses", sa.Integer(), nullable=False),
        sa.Column("use_count", sa.Integer(), server_default="0", nullable=False),
        sa.Column("revoked_at", postgresql.TIMESTAMP(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            postgresql.TIMESTAMP(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            postgresql.TIMESTAMP(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            _in("role", ("editor", "viewer")), name=op.f("ck_trip_invite_links_role")
        ),
        sa.CheckConstraint(
            "max_uses >= 1 AND max_uses <= 100", name=op.f("ck_trip_invite_links_max_uses")
        ),
        sa.CheckConstraint(
            "use_count >= 0 AND use_count <= max_uses", name=op.f("ck_trip_invite_links_use_count")
        ),
        sa.ForeignKeyConstraint(
            ["trip_id"],
            ["trips.id"],
            name=op.f("fk_trip_invite_links_trip_id_trips"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["created_by_user_id"],
            ["users.id"],
            name=op.f("fk_trip_invite_links_created_by_user_id_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_trip_invite_links")),
        sa.UniqueConstraint("token_hash", name="uq_trip_invite_links_token_hash"),
    )
    op.create_index("ix_trip_invite_links_trip_id", "trip_invite_links", ["trip_id"])
    op.create_index(
        "uq_trip_invite_links_one_active",
        "trip_invite_links",
        ["trip_id", "role"],
        unique=True,
        postgresql_where=sa.text("revoked_at IS NULL"),
    )
    op.add_column("trip_members", sa.Column("joined_via_link_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        op.f("fk_trip_members_joined_via_link_id_trip_invite_links"),
        "trip_members",
        "trip_invite_links",
        ["joined_via_link_id"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint(
        "fk_trip_members_joined_via_link_id_trip_invite_links", "trip_members", type_="foreignkey"
    )
    op.drop_column("trip_members", "joined_via_link_id")
    op.drop_table("trip_invite_links")
    op.execute("DELETE FROM notifications WHERE kind = 'member_joined'")
    _set_kind_check(_OLD_KINDS)
