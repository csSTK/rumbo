"""places.country_code: backfill rows stored as 'ZZ'

POI places were stored with the unknown country 'ZZ' before the country lookup existed. Resolve
them from their point with `integrations.country.country_for_point` (offline). Rows whose point
has no country (open sea) stay 'ZZ'. Batched by keyset so memory stays flat. Updated rows get
`updated_at`
and `version` bumped so synced clients pull the new country. The lookup is imported lazily and
only when 'ZZ' rows exist; it is the lookup as of this release (later changes to it do not
re-run this migration).

Downgrade is a no-op: the old value carried no information and cannot be told apart from rows
that were 'ZZ' for good.

Revision ID: 0046
Revises: 0045
Create Date: 2026-11-20
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0046"
down_revision: str | None = "0045"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

BATCH = 500


def upgrade() -> None:
    conn = op.get_bind()
    if (
        conn.execute(sa.text("SELECT 1 FROM places WHERE country_code = 'ZZ' LIMIT 1")).first()
        is None
    ):
        return
    from rumbo.integrations.country import UNKNOWN_COUNTRY, country_for_point

    last = "00000000-0000-0000-0000-000000000000"
    while True:
        rows = conn.execute(
            sa.text(
                "SELECT id, ST_X(location::geometry) AS lon, ST_Y(location::geometry) AS lat "
                "FROM places WHERE country_code = :zz AND id > CAST(:last AS uuid) "
                "ORDER BY id LIMIT :n"
            ),
            {"zz": UNKNOWN_COUNTRY, "last": last, "n": BATCH},
        ).all()
        if not rows:
            return
        updates = [
            {"c": code, "id": row.id}
            for row in rows
            if (code := country_for_point(row.lon, row.lat))
        ]
        if updates:
            conn.execute(
                sa.text(
                    "UPDATE places SET country_code = :c, updated_at = now(), "
                    "version = version + 1 WHERE id = :id"
                ),
                updates,
            )
        last = str(rows[-1].id)


def downgrade() -> None:
    """No-op: see the module docstring."""
