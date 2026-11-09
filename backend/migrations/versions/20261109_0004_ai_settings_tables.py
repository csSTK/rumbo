"""ai settings tables: user_ai_settings, user_ai_provider_configs, ai_usage

Revision ID: 0004
Revises: 0003
Create Date: 2026-11-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0004"
down_revision: str | None = "0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)
PROVIDERS = ("anthropic", "openai_compatible", "gemini")
STATUSES = ("valid", "invalid")
FEATURES = ("draft", "repair", "feasibility_text", "extraction", "chat")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


def _timestamps() -> list[sa.Column]:  # type: ignore[type-arg]
    return [
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
    ]


def upgrade() -> None:
    op.create_table(
        "user_ai_settings",
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("active_provider", sa.String(20), nullable=True),
        *_timestamps(),
        sa.PrimaryKeyConstraint("user_id", name="pk_user_ai_settings"),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name="fk_user_ai_settings_user_id_users", ondelete="CASCADE"
        ),
        sa.CheckConstraint(
            "active_provider IS NULL OR " + _in("active_provider", PROVIDERS),
            name="ck_user_ai_settings_active_provider",
        ),
    )
    op.create_table(
        "user_ai_provider_configs",
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("base_url", sa.Text(), nullable=False),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("api_key_ciphertext", sa.LargeBinary(), nullable=False),
        sa.Column("api_key_hint", sa.Text(), nullable=False),
        sa.Column("status", sa.String(10), nullable=False),
        sa.Column("verified_at", _TS, nullable=True),
        sa.Column("last_error", sa.Text(), nullable=True),
        *_timestamps(),
        sa.PrimaryKeyConstraint("user_id", "provider", name="pk_user_ai_provider_configs"),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_user_ai_provider_configs_user_id_users",
            ondelete="CASCADE",
        ),
        sa.CheckConstraint(_in("provider", PROVIDERS), name="ck_user_ai_provider_configs_provider"),
        sa.CheckConstraint(_in("status", STATUSES), name="ck_user_ai_provider_configs_status"),
    )
    op.create_table(
        "ai_usage",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("feature", sa.String(20), nullable=False),
        sa.Column("provider", sa.String(20), nullable=False),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("input_tokens", sa.Integer(), server_default="0", nullable=False),
        sa.Column("output_tokens", sa.Integer(), server_default="0", nullable=False),
        sa.Column("cache_read_tokens", sa.Integer(), server_default="0", nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_ai_usage"),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name="fk_ai_usage_user_id_users", ondelete="CASCADE"
        ),
        sa.CheckConstraint(_in("feature", FEATURES), name="ck_ai_usage_feature"),
        sa.CheckConstraint(_in("provider", PROVIDERS), name="ck_ai_usage_provider"),
        sa.CheckConstraint(
            "input_tokens >= 0 AND output_tokens >= 0 AND cache_read_tokens >= 0",
            name="ck_ai_usage_tokens",
        ),
    )
    op.create_index("ix_ai_usage_user_id_created_at", "ai_usage", ["user_id", "created_at"])


def downgrade() -> None:
    op.drop_table("ai_usage")
    op.drop_table("user_ai_provider_configs")
    op.drop_table("user_ai_settings")
