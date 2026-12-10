"""Low-emission-zone cache: zone polygons from OSM and the 1-degree cells already fetched.

Not trip data: no trip or user foreign keys, never synced. `lez_area_fetches` is the fetch ledger
(a failed cell is a negative cache entry); `low_emission_zones` holds the polygons.
"""

import datetime as dt
import json
import uuid
from typing import Any

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    Index,
    String,
    UniqueConstraint,
    false,
    func,
)
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.types import UserDefinedType

from rumbo.common.db import Base

LEZ_KINDS = ("low_emission_zone", "limited_traffic")

# Polygons -> rings -> (longitude, latitude); the first ring of a polygon is its outer ring.
type MultiPolygonCoords = list[list[list[tuple[float, float]]]]


def _ring_wkt(ring: list[tuple[float, float]]) -> str:
    return "(" + ", ".join(f"{float(lon)!r} {float(lat)!r}" for lon, lat in ring) + ")"


class GeographyMultiPolygon(UserDefinedType[MultiPolygonCoords]):
    """PostGIS `geography(MultiPolygon, 4326)`; Python side is nested `(lon, lat)` coordinates."""

    cache_ok = True

    def get_col_spec(self, **kw: Any) -> str:
        return "geography(MultiPolygon, 4326)"

    def bind_processor(self, dialect: Any) -> Any:
        def process(value: MultiPolygonCoords | None) -> str | None:
            if value is None:
                return None
            polygons = ", ".join("(" + ", ".join(_ring_wkt(r) for r in p) + ")" for p in value)
            return f"SRID=4326;MULTIPOLYGON({polygons})"

        return process

    def bind_expression(self, bindvalue: Any) -> ColumnElement[Any]:
        return func.ST_GeogFromText(bindvalue, type_=self)

    def column_expression(self, col: Any) -> ColumnElement[Any]:
        return func.ST_AsGeoJSON(col, type_=self)

    def result_processor(self, dialect: Any, coltype: Any) -> Any:
        def process(value: str | None) -> MultiPolygonCoords | None:
            if value is None:
                return None
            coords = json.loads(value)["coordinates"]
            return [[[(p[0], p[1]) for p in ring] for ring in poly] for poly in coords]

        return process


@compiles(GeographyMultiPolygon)
def _compile_geography_multipolygon(type_: GeographyMultiPolygon, compiler: Any, **kw: Any) -> str:
    return type_.get_col_spec()


class LowEmissionZone(Base):
    __tablename__ = "low_emission_zones"
    __table_args__ = (
        UniqueConstraint("osm_ref", name="uq_low_emission_zones_osm_ref"),
        CheckConstraint("kind IN ('low_emission_zone', 'limited_traffic')", name="kind"),
        Index("ix_low_emission_zones_geom", "geom", postgresql_using="gist"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    osm_ref: Mapped[str] = mapped_column(String(64))
    kind: Mapped[str] = mapped_column(String(20))
    name: Mapped[str | None] = mapped_column(String(200), default=None)
    country_code: Mapped[str] = mapped_column(String(2))
    website: Mapped[str | None] = mapped_column(String(500), default=None)
    geom: Mapped[MultiPolygonCoords] = mapped_column(GeographyMultiPolygon())
    fetched_at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True))


class LezAreaFetch(Base):
    __tablename__ = "lez_area_fetches"

    # 1-degree grid cell, 'lon:lat' of its south-west corner.
    cell: Mapped[str] = mapped_column(String(16), primary_key=True)
    fetched_at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True))
    failed: Mapped[bool] = mapped_column(Boolean, server_default=false(), default=False)
