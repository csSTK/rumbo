"""Every feasibility issue carries structured params next to its English message, so the
frontend can render the text in the user's language."""

import ast
import inspect
import uuid
from datetime import date, time

from rumbo.integrations.weather import DailyForecast
from rumbo.planner import feasibility as f
from rumbo.planner.schemas import DraftIssue, IssueOut

D0 = uuid.uuid4()
S = [uuid.uuid4() for _ in range(3)]
START = date(2026, 11, 9)  # a Monday


def _stop(i: int, **kw) -> f.StopData:  # type: ignore[no-untyped-def]
    return f.StopData(id=S[i], day_id=D0, position=i, **kw)


def _days() -> list[f.DayData]:
    return [f.DayData(id=D0, position=0)]


def _leg(minutes: int, km: float) -> f.LegData:
    return f.LegData(S[0], S[1], "drive", int(km * 1000), minutes * 60)


def _fc(**kw) -> DailyForecast:  # type: ignore[no-untyped-def]
    base = dict(
        weather_code=1, temp_max=None, temp_min=None, precipitation_mm=None,
        precipitation_probability=None, wind_gusts_kmh=None,
    )  # fmt: skip
    return DailyForecast(date=START, **{**base, **kw})  # type: ignore[arg-type]


def test_drive_time_params() -> None:
    t = f.TripData(max_drive_minutes_per_day=240)
    (i,) = f.check_drive_time(t, _days(), [_stop(0), _stop(1)], [_leg(360, 400)])
    assert i.params == {"day": 1, "hours": 6.0, "limit_hours": 4.0}


def test_day_overfull_params() -> None:
    stops = [_stop(0, duration_minutes=900)]
    (i,) = f.check_day_overfull(f.TripData(), _days(), stops, [])
    assert i.params == {
        "day": 1,
        "hours": 15.0,
        "window_start": "08:00",
        "window_end": "22:00",
        "window_hours": 14,
    }


def test_closed_params() -> None:
    s = _stop(0, name="Museum", planned_arrival=time(20), opening_hours="Mo-Fr 09:00-17:00")
    (i,) = f.check_closed(f.TripData(start_date=START), _days(), [s])
    assert i.params == {"name": "Museum", "date": "2026-11-09", "time": "20:00"}


def test_closed_params_unnamed_stop_has_empty_name() -> None:
    s = _stop(0, planned_arrival=time(20), opening_hours="Mo-Fr 09:00-17:00")
    (i,) = f.check_closed(f.TripData(start_date=START), _days(), [s])
    assert i.params["name"] == ""


def test_no_overnight_params() -> None:
    d = [f.DayData(D0, 0), f.DayData(uuid.uuid4(), 1)]
    (i,) = f.check_no_overnight(d, [_stop(0)])
    assert i.params == {"day": 1}


def test_ev_range_params() -> None:
    t = f.TripData(vehicle_profile="ev", ev_range_km=300)
    (i,) = f.check_ev_range(t, [_stop(0), _stop(1)], [_leg(240, 350)])
    assert i.params == {"km": 350, "range_km": 300}


def test_budget_params() -> None:
    stops = [_stop(0, price_hint_minor=6000, price_hint_currency="EUR")]
    t = f.TripData(daily_budget_minor=5000, daily_budget_currency="EUR")
    (i,) = f.check_budget(t, _days(), stops)
    assert i.params == {"day": 1, "total_minor": 6000, "limit_minor": 5000, "currency": "EUR"}


def test_unresolved_place_params() -> None:
    (i,) = f.check_unresolved_place([_stop(0, name="Nowhere", place_resolved=False)])
    assert i.params == {"name": "Nowhere"}


def test_weather_params_per_problem() -> None:
    fc = _fc(precipitation_mm=25, precipitation_probability=90, wind_gusts_kmh=80, temp_max=40)
    out = f.check_weather(_days(), {D0: fc})
    assert [(i.params["problem"], i.params["day"]) for i in out] == [
        ("heavy_rain", 1), ("strong_gusts", 1), ("heat", 1),
    ]  # fmt: skip
    assert out[0].params["mm"] == 25 and out[1].params["kmh"] == 80 and out[2].params["temp"] == 40
    likely = f.check_weather(_days(), {D0: _fc(precipitation_mm=12, precipitation_probability=85)})
    assert likely[0].params == {"day": 1, "problem": "likely_rain", "mm": 12, "chance": 85}


def test_driving_after_dark_params() -> None:
    lisbon = dict(lat=38.72, lon=-9.14, timezone="Europe/Lisbon")
    stops = [_stop(0, **lisbon), _stop(1, name="Sintra", planned_arrival=time(20, 30), **lisbon)]
    (i,) = f.check_driving_after_dark(f.TripData(start_date=START), _days(), stops, [_leg(60, 50)])
    assert set(i.params) == {"day", "name", "arrival", "minutes_after_sunset"}
    assert i.params["day"] == 1 and i.params["name"] == "Sintra" and i.params["arrival"] == "20:30"
    assert isinstance(i.params["minutes_after_sunset"], int)


def test_driving_after_dark_unnamed_stop_has_empty_name_param() -> None:
    lisbon = dict(lat=38.72, lon=-9.14, timezone="Europe/Lisbon")
    stops = [_stop(0, **lisbon), _stop(1, planned_arrival=time(20, 30), **lisbon)]
    (i,) = f.check_driving_after_dark(f.TripData(start_date=START), _days(), stops, [_leg(60, 50)])
    assert i.params["name"] == ""
    assert i.message.startswith("You arrive at A stop at 20:30")  # English fallback unchanged


def test_leg_hazards_flag_unnamed_stops_without_english_text_in_params() -> None:
    stops = [_stop(0), _stop(1, name="Pass")]
    legs = [
        f.LegData(S[0], S[1], "drive", 50_000, 3600, unpaved_m=2000, has_ferry=True),
        f.LegData(S[1], S[0], "drive", 50_000, 3600, has_ferry=True),
    ]
    out = f.check_leg_hazards(f.TripData(start_date=START), _days(), stops, legs)
    assert [i.code for i in out] == ["unpaved_road", "ferry_on_leg", "ferry_on_leg"]
    for i in out:
        assert "A stop" not in {v for v in i.params.values() if isinstance(v, str)}
    assert out[0].params["from_unnamed"] == 1 and "to_unnamed" not in out[0].params
    assert out[2].params["to_unnamed"] == 1 and "from_unnamed" not in out[2].params
    assert "from A stop to Pass" in out[1].message  # English fallback unchanged
    assert out[0].params["from"] != ""  # an unnamed stop is not the origin ("")


def test_issue_out_exposes_params_and_message() -> None:
    (i,) = f.check_unresolved_place([_stop(0, name="Nowhere", place_resolved=False)])
    out = IssueOut(**vars(i))
    assert out.params == {"name": "Nowhere"} and "could not be matched" in out.message


def test_draft_issue_params_default_to_empty() -> None:
    assert DraftIssue(severity="error", code="x", message="m").params == {}


# Every error_code a failed planner run can carry. Keep in sync with the `run` entries of
# frontend/src/locales/{en,de}/errors.json (frontend errorText.test.ts checks them).
RUN_ERROR_CODES = {
    "draft_failed", "ai_key_removed", "ai_key_rejected", "ai_quota", "ai_rate_limited",
    "ai_refusal", "ai_truncated", "ai_invalid_output", "ai_unavailable", "timeout",
    "unexpected", "interrupted",
}  # fmt: skip


def _subclasses(cls: type) -> set[type]:
    out: set[type] = set()
    for sub in cls.__subclasses__():
        out |= {sub} | _subclasses(sub)
    return out


def _literal_codes(source: str) -> set[str]:
    """String literals assigned to `error_code` / `code` or returned by `_failure_code`."""
    codes: set[str] = set()

    def strings(node: ast.AST | None) -> set[str]:
        return (
            {
                n.value
                for n in ast.walk(node)
                if isinstance(n, ast.Constant) and isinstance(n.value, str)
            }
            if node is not None
            else set()
        )

    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Assign):
            names = {t.id for t in node.targets if isinstance(t, ast.Name)}
            if names & {"error_code", "AI_KEY_REMOVED"}:
                codes |= strings(node.value)
            if any(isinstance(t, ast.Name) and t.id == "code" for t in node.targets):
                codes |= strings(node.value)
        elif isinstance(node, ast.FunctionDef) and node.name == "_failure_code":
            for ret in ast.walk(node):
                if isinstance(ret, ast.Return):
                    codes |= strings(ret.value)
    return codes


def _produced_run_codes() -> set[str]:
    from rumbo.integrations.llm.types import LlmError
    from rumbo.jobs.stale_planner_runs import STALE_ERROR_CODE
    from rumbo.planner import draft

    codes = {STALE_ERROR_CODE, draft.DraftFailed.code}
    codes |= {c.code for c in _subclasses(draft.DraftFailed)}
    for cls in {LlmError} | _subclasses(LlmError):
        try:
            codes.add(draft._failure_code(cls("x")))
        except TypeError:  # a subclass with its own constructor: not raised by adapters bare
            pass
    codes |= _literal_codes(inspect.getsource(draft))
    return codes


def test_run_error_codes_are_the_ones_the_ui_knows() -> None:
    assert _produced_run_codes() <= RUN_ERROR_CODES


def test_a_new_run_error_code_literal_is_detected() -> None:
    found = _literal_codes('error_code = "zzz"\n')
    assert found == {"zzz"} and not found <= RUN_ERROR_CODES


def test_stop_data_keeps_an_unnamed_place_name_empty_and_the_warning_flags_it() -> None:
    """Feasibility params stay language-neutral: an unnamed stop is '' (no English category label),
    so the leg hazards carry the *_unnamed flag and the client words it."""
    from rumbo.planner.service import _stop_data
    from rumbo.trips.models import Place, Stop

    place = Place(name="", category="sight", location=(0.0, 0.0), country_code="PT")
    stop = Stop(
        id=uuid.uuid4(), day_id=uuid.uuid4(), place_id=uuid.uuid4(), position=0, kind="other"
    )
    data = _stop_data(stop, place)
    assert data.name == ""
    assert data.place_resolved
