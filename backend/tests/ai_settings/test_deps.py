from rumbo.ai_settings import deps
from rumbo.planner import router as planner_router
from rumbo.pois import router as pois_router


def test_optional_ai_is_defined_in_ai_settings_deps_and_shared() -> None:
    assert callable(getattr(deps, "optional_ai", None))
    assert planner_router.optional_ai is deps.optional_ai
    assert pois_router.optional_ai is deps.optional_ai
