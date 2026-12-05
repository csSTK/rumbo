"""Rename CHECK constraints that carry a doubled ck_<table>_ prefix

Earlier migrations passed full names (ck_<table>_<x>) to CheckConstraint while the naming
convention adds ck_<table>_ again. The models already produce the single-prefixed names.

Revision ID: 0061
Revises: 0060
Create Date: 2026-12-05
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0061"
down_revision: str | None = "0060"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# (table, single-prefixed name, doubled name) as found at revision 0060. The doubled
# user_ai_provider_configs name was truncated to 63 characters with a hash by SQLAlchemy.
_RENAMES: tuple[tuple[str, str, str], ...] = (
    ("ai_usage", "ck_ai_usage_feature", "ck_ai_usage_ck_ai_usage_feature"),
    ("ai_usage", "ck_ai_usage_provider", "ck_ai_usage_ck_ai_usage_provider"),
    ("ai_usage", "ck_ai_usage_tokens", "ck_ai_usage_ck_ai_usage_tokens"),
    ("bookings", "ck_bookings_ends_after_starts", "ck_bookings_ck_bookings_ends_after_starts"),
    (
        "bookings",
        "ck_bookings_price_and_currency_together",
        "ck_bookings_ck_bookings_price_and_currency_together",
    ),
    ("bookings", "ck_bookings_price_minor", "ck_bookings_ck_bookings_price_minor"),
    ("bookings", "ck_bookings_source", "ck_bookings_ck_bookings_source"),
    ("bookings", "ck_bookings_type", "ck_bookings_ck_bookings_type"),
    (
        "chat_messages",
        "ck_chat_messages_proposal_status",
        "ck_chat_messages_ck_chat_messages_proposal_status",
    ),
    ("chat_messages", "ck_chat_messages_role", "ck_chat_messages_ck_chat_messages_role"),
    ("days", "ck_days_position", "ck_days_ck_days_position"),
    ("documents", "ck_documents_kind", "ck_documents_ck_documents_kind"),
    ("documents", "ck_documents_size_non_negative", "ck_documents_ck_documents_size_non_negative"),
    (
        "expense_shares",
        "ck_expense_shares_share_minor",
        "ck_expense_shares_ck_expense_shares_share_minor",
    ),
    ("expense_shares", "ck_expense_shares_weight", "ck_expense_shares_ck_expense_shares_weight"),
    ("expenses", "ck_expenses_amount_minor", "ck_expenses_ck_expenses_amount_minor"),
    ("expenses", "ck_expenses_amount_trip_minor", "ck_expenses_ck_expenses_amount_trip_minor"),
    ("expenses", "ck_expenses_category", "ck_expenses_ck_expenses_category"),
    ("expenses", "ck_expenses_currency", "ck_expenses_ck_expenses_currency"),
    ("expenses", "ck_expenses_fx_rate", "ck_expenses_ck_expenses_fx_rate"),
    ("expenses", "ck_expenses_split_method", "ck_expenses_ck_expenses_split_method"),
    ("fx_rates", "ck_fx_rates_currency", "ck_fx_rates_ck_fx_rates_currency"),
    ("fx_rates", "ck_fx_rates_rate", "ck_fx_rates_ck_fx_rates_rate"),
    ("inbound_emails", "ck_inbound_emails_kind", "ck_inbound_emails_ck_inbound_emails_kind"),
    ("inbound_emails", "ck_inbound_emails_status", "ck_inbound_emails_ck_inbound_emails_status"),
    (
        "magic_link_tokens",
        "ck_magic_link_tokens_user_or_email",
        "ck_magic_link_tokens_ck_magic_link_tokens_user_or_email",
    ),
    ("places", "ck_places_price_hint", "ck_places_ck_places_price_hint"),
    ("planner_runs", "ck_planner_runs_kind", "ck_planner_runs_ck_planner_runs_kind"),
    ("planner_runs", "ck_planner_runs_status", "ck_planner_runs_ck_planner_runs_status"),
    ("route_legs", "ck_route_legs_distance_m", "ck_route_legs_ck_route_legs_distance_m"),
    ("route_legs", "ck_route_legs_duration_s", "ck_route_legs_ck_route_legs_duration_s"),
    ("route_legs", "ck_route_legs_mode", "ck_route_legs_ck_route_legs_mode"),
    ("route_legs", "ck_route_legs_unpaved_m", "ck_route_legs_ck_route_legs_unpaved_m"),
    ("settlements", "ck_settlements_amount_minor", "ck_settlements_ck_settlements_amount_minor"),
    ("settlements", "ck_settlements_currency", "ck_settlements_ck_settlements_currency"),
    (
        "settlements",
        "ck_settlements_distinct_users",
        "ck_settlements_ck_settlements_distinct_users",
    ),
    ("stays", "ck_stays_nights", "ck_stays_ck_stays_nights"),
    ("stays", "ck_stays_position", "ck_stays_ck_stays_position"),
    ("stops", "ck_stops_duration_minutes", "ck_stops_ck_stops_duration_minutes"),
    ("stops", "ck_stops_kind", "ck_stops_ck_stops_kind"),
    ("stops", "ck_stops_position", "ck_stops_ck_stops_position"),
    ("stops", "ck_stops_source", "ck_stops_ck_stops_source"),
    ("trip_invites", "ck_trip_invites_role", "ck_trip_invites_ck_trip_invites_role"),
    ("trip_invites", "ck_trip_invites_status", "ck_trip_invites_ck_trip_invites_status"),
    ("trip_members", "ck_trip_members_role", "ck_trip_members_ck_trip_members_role"),
    ("trips", "ck_trips_daily_budget_minor", "ck_trips_ck_trips_daily_budget_minor"),
    ("trips", "ck_trips_ev_range_km", "ck_trips_ck_trips_ev_range_km"),
    ("trips", "ck_trips_max_drive_minutes_per_day", "ck_trips_ck_trips_max_drive_minutes_per_day"),
    ("trips", "ck_trips_travel_style", "ck_trips_ck_trips_travel_style"),
    ("trips", "ck_trips_vehicle_height_m", "ck_trips_ck_trips_vehicle_height_m"),
    ("trips", "ck_trips_vehicle_length_m", "ck_trips_ck_trips_vehicle_length_m"),
    ("trips", "ck_trips_vehicle_profile", "ck_trips_ck_trips_vehicle_profile"),
    ("trips", "ck_trips_vehicle_weight_t", "ck_trips_ck_trips_vehicle_weight_t"),
    ("trips", "ck_trips_vehicle_width_m", "ck_trips_ck_trips_vehicle_width_m"),
    (
        "user_ai_provider_configs",
        "ck_user_ai_provider_configs_provider",
        "ck_user_ai_provider_configs_ck_user_ai_provider_configs_4f4b",
    ),
    (
        "user_ai_provider_configs",
        "ck_user_ai_provider_configs_status",
        "ck_user_ai_provider_configs_ck_user_ai_provider_configs_status",
    ),
    (
        "user_ai_settings",
        "ck_user_ai_settings_active_provider",
        "ck_user_ai_settings_ck_user_ai_settings_active_provider",
    ),
)


def _rename(table: str, old: str, new: str) -> None:
    op.execute(
        sa.text(
            f'ALTER TABLE "{table}" RENAME CONSTRAINT "{old}" TO "{new}"'  # noqa: S608
        )
    )


def upgrade() -> None:
    found = op.get_bind().execute(
        sa.text(
            "SELECT c.conrelid::regclass::text, c.conname FROM pg_constraint c "
            "WHERE c.contype = 'c' AND c.connamespace = 'public'::regnamespace "
            "AND c.conname LIKE 'ck\\_%'"
        )
    )
    known = {doubled: (table, single) for table, single, doubled in _RENAMES}
    for table, name in found.all():
        if name in known:
            _rename(table, name, known[name][1])
        elif name.startswith(f"ck_{table}_ck_{table}_"):
            _rename(table, name, name.replace(f"ck_{table}_ck_{table}_", f"ck_{table}_", 1))


def downgrade() -> None:
    for table, single, doubled in _RENAMES:
        _rename(table, single, doubled)
