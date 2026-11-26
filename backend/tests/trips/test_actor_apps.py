"""Each further actor of a test has its own app, so per-actor overrides stay per actor."""


async def test_override_on_one_actors_app_does_not_reach_the_other_actor(make_actor) -> None:  # type: ignore[no-untyped-def]
    first = await make_actor("first@example.com")
    second = await make_actor("second@example.com")
    assert first.app is not second.app
    marker_a, marker_b = object(), object()
    second.app.dependency_overrides[marker_a] = lambda: 1  # type: ignore[attr-defined]
    assert marker_a not in first.app.dependency_overrides  # type: ignore[attr-defined]
    first.app.dependency_overrides[marker_b] = lambda: 2  # type: ignore[attr-defined]
    assert marker_b not in second.app.dependency_overrides  # type: ignore[attr-defined]
