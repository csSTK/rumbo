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


@pytest.mark.parametrize(
    ("locale", "kind_label", "date_text"),
    [("en", "ID card", "12/01/2026"), ("de", "Personalausweis", "01.12.2026")],
)
def test_document_expiring_localizes_kind_and_date(
    locale: str, kind_label: str, date_text: str
) -> None:
    out = render_push("document_expiring", {"kind": "id_card", "date": "2026-12-01"}, locale, "t")
    assert kind_label in out["body"]
    assert date_text in out["body"]
    assert "id_card" not in out["body"]
    assert "2026-12-01" not in out["body"]


@pytest.mark.parametrize(("locale", "generic"), [("en", "document"), ("de", "Dokument")])
def test_document_expiring_unknown_kind_falls_back_to_generic_document(
    locale: str, generic: str
) -> None:
    out = render_push(
        "document_expiring", {"kind": "boarding_pass", "date": "2026-12-01"}, locale, "t"
    )
    assert generic in out["body"]
    assert "boarding_pass" not in out["body"]


def test_document_expiring_keeps_unparseable_date_out_of_the_text_as_given() -> None:
    out = render_push("document_expiring", {"kind": "visa", "date": "soon"}, "en", "t")
    assert "visa" in out["body"]
    assert "{" not in out["body"]


def test_poll_started_text_in_both_languages() -> None:
    en = render_push("poll_started", {"trip": "Portugal"}, "en", "t")
    de = render_push("poll_started", {"trip": "Portugal"}, "de", "t")
    assert "Portugal" in en["body"] and "vote" in en["body"].lower()
    assert "Portugal" in de["body"] and "abstimm" in de["body"].lower()
