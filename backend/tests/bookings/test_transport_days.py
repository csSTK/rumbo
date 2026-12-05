from rumbo.bookings import transport_days
from rumbo.planner import service as planner_service
from rumbo.planner import transport as planner_tr


def test_planner_and_trips_share_one_transport_helper() -> None:
    assert planner_service.transport_by_day is transport_days.transport_by_day
    assert planner_service.day_transport is transport_days.day_transport
    assert planner_tr.transport_windows.__module__ == "rumbo.bookings.transport_windows"
