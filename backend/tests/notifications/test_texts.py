import pytest

from rumbo.notifications.models import NOTIFICATION_KINDS
from rumbo.notifications.texts import render_push


@pytest.mark.parametrize("kind", NOTIFICATION_KINDS)
@pytest.mark.parametrize("locale", ["en", "de", "fr"])
def test_every_kind_renders_without_params(kind: str, locale: str) -> None:
    out = render_push(kind, {}, locale, "t")
    assert out["title"] and out["body"]
    assert "{" not in out["body"]
    assert out["url"] == "/"
    assert out["tag"] == "t"


def test_language_and_params() -> None:
    en = render_push("trip_invite", {"trip": "Portugal", "url": "/trips/1"}, "en", "t")
    de = render_push("trip_invite", {"trip": "Portugal"}, "de", "t")
    assert "Portugal" in en["body"] and en["url"] == "/trips/1"
    assert "eingeladen" in de["body"]
