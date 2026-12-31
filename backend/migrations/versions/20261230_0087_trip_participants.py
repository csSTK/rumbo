"""trip_participants: who ever took part in a trip, so a settled member can leave

The budget rows (expense payer, shares, settlements) used to reference `trip_members`, so a
member with any budget row could never be deleted. They now reference `trip_participants`, which
is filled by a trigger whenever a member row is inserted and never loses a row on its own. A
member who leaves or is removed loses the `trip_members` row (and with it every access), while
their name and past expenses stay in the budget as a former member. Rejoining inserts a new
`trip_members` row; the participant row is reused.

The downgrade points the budget rows back at `trip_members` and fails while a former member
still has budget rows.

Revision ID: 0087
Revises: 0086
Create Date: 2026-12-30
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0087"
down_revision: str | None = "0086"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_FKS = (
    ("expenses", "fk_expenses_trip_id_paid_by_user_id_", ["trip_id", "paid_by_user_id"]),
    ("expense_shares", "fk_expense_shares_trip_id_user_id_", ["trip_id", "user_id"]),
    ("settlements", "fk_settlements_trip_id_from_user_id_", ["trip_id", "from_user_id"]),
    ("settlements", "fk_settlements_trip_id_to_user_id_", ["trip_id", "to_user_id"]),
)


def _repoint(source: str, target: str) -> None:
    for table, prefix, cols in _FKS:
        op.drop_constraint(prefix + source, table, type_="foreignkey")
        op.create_foreign_key(
            prefix + target,
            table,
            target,
            cols,
            ["trip_id", "user_id"],
            deferrable=True,
            initially="IMMEDIATE",
        )


def upgrade() -> None:
    op.create_table(
        "trip_participants",
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.PrimaryKeyConstraint("trip_id", "user_id", name="pk_trip_participants"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_trip_participants_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name="fk_trip_participants_user_id_users", ondelete="CASCADE"
        ),
    )
    op.create_index("ix_trip_participants_user_id", "trip_participants", ["user_id"])
    op.execute(
        "INSERT INTO trip_participants (trip_id, user_id) SELECT trip_id, user_id FROM trip_members"
    )
    _repoint("trip_members", "trip_participants")
    op.execute(
        """
        CREATE FUNCTION trip_members_add_participant() RETURNS trigger AS $$
        BEGIN
            INSERT INTO trip_participants (trip_id, user_id) VALUES (NEW.trip_id, NEW.user_id)
            ON CONFLICT DO NOTHING;
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
        """
    )
    op.execute(
        "CREATE TRIGGER trip_members_add_participant AFTER INSERT ON trip_members "
        "FOR EACH ROW EXECUTE FUNCTION trip_members_add_participant()"
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER trip_members_add_participant ON trip_members")
    op.execute("DROP FUNCTION trip_members_add_participant()")
    _repoint("trip_participants", "trip_members")
    op.drop_index("ix_trip_participants_user_id", table_name="trip_participants")
    op.drop_table("trip_participants")
