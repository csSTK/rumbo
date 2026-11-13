from rumbo.config import Settings, get_settings
from rumbo.integrations.transport.base import (
    TrainQuery,
    TransportFailure,
    TransportNotFound,
    TransportOff,
    TransportRateLimited,
    TransportResult,
    TransportStatus,
    TransportStatusSource,
)
from rumbo.integrations.transport.db_timetables import DbTimetablesSource
from rumbo.integrations.transport.swiss import SwissOjpSource


def get_transport_sources(settings: Settings | None = None) -> dict[str, TransportStatusSource]:
    """Both providers by name; an unconfigured one answers every query with `TransportOff`."""
    s = settings or get_settings()
    return {
        "db": DbTimetablesSource(
            s.db_client_id, s.db_api_key.get_secret_value() if s.db_api_key else None
        ),
        "sbb": SwissOjpSource(s.swiss_api_key.get_secret_value() if s.swiss_api_key else None),
    }


__all__ = [
    "DbTimetablesSource",
    "SwissOjpSource",
    "TrainQuery",
    "TransportFailure",
    "TransportNotFound",
    "TransportOff",
    "TransportRateLimited",
    "TransportResult",
    "TransportStatus",
    "TransportStatusSource",
    "get_transport_sources",
]
