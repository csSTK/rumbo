from rumbo.ai_settings.models import FEATURES


def test_hints_is_a_known_feature() -> None:
    assert "hints" in FEATURES
