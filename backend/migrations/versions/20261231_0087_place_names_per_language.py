"""places.names: place names per language; unnamed POIs lose their English fallback name

`names` maps a two-letter language to the name stored in it (`name` stays the default). POIs
without an OSM name used to be stored with an English label ('Campsite', 'Dump station', ...);
those rows become unnamed (empty name) and the readers show the category label in their own
language. The downgrade drops the map and writes the English labels back.

Revision ID: 0087
Revises: 0086
Create Date: 2026-12-31
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0087"
down_revision: str | None = "0086"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# The labels `pois.service._FALLBACK_NAMES` used to store (category -> name), frozen here.
FALLBACK_NAMES = {
    "campsite": "Campsite",
    "overnight_parking": "Overnight parking",
    "dump_station": "Dump station",
    "fuel": "Fuel station",
    "charging": "Charging station",
    "hostel": "Hostel",
    "hotel": "Hotel",
    "guest_house": "Guest house",
    "sight": "Sight",
    "museum": "Museum",
    "food": "Restaurant",
    "cafe": "Cafe",
    "bar": "Bar",
    "park": "Park",
}


def upgrade() -> None:
    op.add_column(
        "places",
        sa.Column(
            "names",
            postgresql.JSONB(),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
    )
    bind = op.get_bind()
    for category, label in FALLBACK_NAMES.items():
        # OSM-sourced rows only: a user-made or geocoder place that is really called 'Hotel' stays.
        bind.execute(
            sa.text(
                "UPDATE places SET name = '', updated_at = now(), version = version + 1 "
                "WHERE external_ref LIKE 'osm:%' "
                "AND category = :category AND name = :label"
            ),
            {"category": category, "label": label},
        )


def downgrade() -> None:
    bind = op.get_bind()
    for category, label in FALLBACK_NAMES.items():
        bind.execute(
            sa.text(
                "UPDATE places SET name = :label, updated_at = now(), version = version + 1 "
                "WHERE name = '' AND category = :category"
            ),
            {"category": category, "label": label},
        )
    bind.execute(
        sa.text(
            "UPDATE places SET name = 'Place', updated_at = now(), version = version + 1 "
            "WHERE name = ''"
        )
    )
    op.drop_column("places", "names")
