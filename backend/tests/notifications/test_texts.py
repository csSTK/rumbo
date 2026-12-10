import pytest

from rumbo.notifications.models import NOTIFICATION_KINDS
from rumbo.notifications.texts import _TEXTS, render_push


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


@pytest.mark.parametrize(
    ("kind", "locale", "title"),
    [
        ("check_in", "en", "Time to check in"),
        ("check_in", "de", "Zeit zum Einchecken"),
        ("time_to_leave", "en", "Time to leave"),
        ("time_to_leave", "de", "Zeit zum Aufbruch"),
        ("lodging_check_out", "en", "Check-out today"),
        ("lodging_check_out", "de", "Heute Check-out"),
    ],
)
def test_reminder_kinds_have_titles_in_both_languages(kind: str, locale: str, title: str) -> None:
    out = render_push(
        kind,
        {"trip": "Portugal", "mode": "flight", "time": "10:30", "place": "Hotel Mar"},
        locale,
        "t",
    )
    assert out["title"] == title
    assert "Portugal" in out["body"]


@pytest.mark.parametrize(
    ("locale", "mode", "word"),
    [
        ("en", "flight", "flight"),
        ("en", "train", "train"),
        ("en", "bus", "bus"),
        ("en", "ferry", "ferry"),
        ("de", "flight", "Flug"),
        ("de", "train", "Zug"),
        ("de", "bus", "Bus"),
        ("de", "ferry", "Fähre"),
    ],
)
def test_reminder_mode_renders_as_localized_word(locale: str, mode: str, word: str) -> None:
    out = render_push("check_in", {"trip": "Portugal", "mode": mode, "time": "10:30"}, locale, "t")
    assert word in out["body"]
    assert "10:30" in out["body"]
    if locale == "de":
        assert mode not in out["body"]


@pytest.mark.parametrize(("locale", "neutral"), [("en", "departure"), ("de", "Abfahrt")])
@pytest.mark.parametrize("payload", [{"mode": "rocket"}, {"mode": 42}, {}])
def test_reminder_unknown_or_missing_mode_renders_neutral_word(
    payload: dict[str, object], locale: str, neutral: str
) -> None:
    out = render_push(
        "time_to_leave", {"trip": "Portugal", "time": "10:30", **payload}, locale, "t"
    )
    assert neutral in out["body"]
    assert "rocket" not in out["body"]
    assert "{" not in out["body"]


def test_reminder_unknown_locale_falls_back_to_english() -> None:
    fr = render_push("time_to_leave", {"mode": "train", "time": "08:05"}, "fr", "t")
    en = render_push("time_to_leave", {"mode": "train", "time": "08:05"}, "en", "t")
    assert fr == en
    assert fr["title"] == "Time to leave"


def test_every_kind_has_english_and_german_texts() -> None:
    for kind in NOTIFICATION_KINDS:
        assert set(_TEXTS[kind]) >= {"en", "de"}, kind


def test_lodging_check_out_names_the_place() -> None:
    out = render_push("lodging_check_out", {"place": "Hotel Mar", "trip": "Portugal"}, "de", "t")
    assert "Hotel Mar" in out["body"]
    assert "{" not in out["body"]


def test_reminder_bodies_match_the_frontend_wording() -> None:
    params = {"trip": "Portugal", "mode": "train", "time": "08:05", "place": "Hotel Mar"}
    assert (
        render_push("time_to_leave", params, "en", "t")["body"]
        == "Leave in time for your train at 08:05 (Portugal)."
    )
    assert (
        render_push("time_to_leave", params, "de", "t")["body"]
        == "Brich rechtzeitig auf: Zug um 08:05 (Portugal)."
    )
    assert (
        render_push("lodging_check_out", params, "de", "t")["body"]
        == "Heute checkst du aus: Hotel Mar (Portugal)."
    )


def test_member_joined_text_in_both_languages() -> None:
    payload = {"name": "Mia", "trip": "Portugal", "url": "/trips/1/members"}
    en = render_push("member_joined", payload, "en", "t")
    de = render_push("member_joined", payload, "de", "t")
    assert en["body"] == "Mia joined Portugal via link."
    assert de["body"] == "Mia ist Portugal per Link beigetreten."
    assert en["url"] == "/trips/1/members"
