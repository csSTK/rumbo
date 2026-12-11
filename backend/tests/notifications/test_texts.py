import re

import pytest

from rumbo.common.locales import SUPPORTED_LOCALES
from rumbo.notifications.models import NOTIFICATION_KINDS
from rumbo.notifications.texts import _TEXTS, render_push


@pytest.mark.parametrize("kind", NOTIFICATION_KINDS)
@pytest.mark.parametrize("locale", ["en", "de", "es", "fr", "it"])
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
    [
        ("en", "ID card", "12/01/2026"),
        ("de", "Personalausweis", "01.12.2026"),
        ("es", "documento de identidad", "01/12/2026"),
        ("fr", "carte d’identité", "01/12/2026"),
    ],
)
def test_document_expiring_localizes_kind_and_date(
    locale: str, kind_label: str, date_text: str
) -> None:
    out = render_push("document_expiring", {"kind": "id_card", "date": "2026-12-01"}, locale, "t")
    assert kind_label in out["body"]
    assert date_text in out["body"]
    assert "id_card" not in out["body"]
    assert "2026-12-01" not in out["body"]


@pytest.mark.parametrize(
    ("locale", "generic"),
    [("en", "document"), ("de", "Dokument"), ("es", "documento"), ("fr", "document")],
)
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
        ("check_in", "es", "Hora de hacer el check-in"),
        ("check_in", "fr", "Moment de s’enregistrer"),
        ("time_to_leave", "en", "Time to leave"),
        ("time_to_leave", "de", "Zeit zum Aufbruch"),
        ("time_to_leave", "es", "Hora de salir"),
        ("time_to_leave", "fr", "Moment de partir"),
        ("lodging_check_out", "en", "Check-out today"),
        ("lodging_check_out", "de", "Heute Check-out"),
        ("lodging_check_out", "es", "Check-out hoy"),
        ("lodging_check_out", "fr", "Départ de l’hébergement aujourd’hui"),
        ("poll_started", "es", "Nueva votación"),
        ("poll_started", "fr", "Nouveau sondage"),
    ],
)
def test_reminder_and_poll_kinds_have_titles_in_every_language(
    kind: str, locale: str, title: str
) -> None:
    out = render_push(
        kind,
        {"trip": "Portugal", "mode": "flight", "time": "10:30", "place": "Hotel Mar"},
        locale,
        "t",
    )
    assert out["title"] == title
    assert "Portugal" in out["body"]
    if locale in ("es", "fr"):
        assert out["body"] != render_push(kind, {"trip": "Portugal"}, "en", "t")["body"]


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
        ("es", "flight", "vuelo"),
        ("es", "bus", "autobús"),
        ("fr", "flight", "vol"),
        ("fr", "ferry", "ferry"),
    ],
)
def test_reminder_mode_renders_as_localized_word(locale: str, mode: str, word: str) -> None:
    out = render_push("check_in", {"trip": "Portugal", "mode": mode, "time": "10:30"}, locale, "t")
    assert word in out["body"]
    assert "10:30" in out["body"]
    if locale == "de":
        assert mode not in out["body"]


@pytest.mark.parametrize(
    ("locale", "neutral"),
    [("en", "departure"), ("de", "Abfahrt"), ("es", "salida"), ("fr", "départ")],
)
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
    it = render_push("time_to_leave", {"mode": "train", "time": "08:05"}, "it", "t")
    en = render_push("time_to_leave", {"mode": "train", "time": "08:05"}, "en", "t")
    assert it == en
    assert it["title"] == "Time to leave"


@pytest.mark.parametrize(
    ("locale", "title"), [("fr-CA", "Moment de partir"), ("es_MX", "Hora de salir")]
)
def test_regional_locale_tags_resolve_to_their_language(locale: str, title: str) -> None:
    out = render_push("time_to_leave", {"mode": "train", "time": "08:05"}, locale, "t")
    assert out["title"] == title


def test_every_kind_has_texts_in_every_supported_locale() -> None:
    for kind in NOTIFICATION_KINDS:
        assert set(_TEXTS[kind]) >= set(SUPPORTED_LOCALES), kind


def test_french_texts_put_a_no_break_space_before_colons() -> None:
    for kind in NOTIFICATION_KINDS:
        for part in _TEXTS[kind]["fr"]:
            assert ": " not in part.replace("\u00a0: ", ""), kind
            assert not any(f" {mark}" in part for mark in "?!;"), kind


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
    assert (
        render_push("time_to_leave", params, "es", "t")["body"]
        == "Sal con tiempo para tu tren de las 08:05 (Portugal)."
    )
    assert (
        render_push("time_to_leave", params, "fr", "t")["body"]
        == "Pars à temps pour ton train de 08:05 (Portugal)."
    )


def test_member_joined_text_in_both_languages() -> None:
    payload = {"name": "Mia", "trip": "Portugal", "url": "/trips/1/members"}
    en = render_push("member_joined", payload, "en", "t")
    de = render_push("member_joined", payload, "de", "t")
    assert en["body"] == "Mia joined Portugal via link."
    assert de["body"] == "Mia ist Portugal per Link beigetreten."
    assert en["url"] == "/trips/1/members"


def _placeholders(text: str) -> set[str]:
    return set(re.findall(r"\{(\w+)\}", text))


def test_every_locale_uses_the_same_placeholders_as_english() -> None:
    for kind, by_locale in _TEXTS.items():
        for locale in SUPPORTED_LOCALES:
            title, body = by_locale[locale]
            assert _placeholders(title) == _placeholders(by_locale["en"][0]), (kind, locale)
            assert _placeholders(body) == _placeholders(by_locale["en"][1]), (kind, locale)


@pytest.mark.parametrize(
    ("kind", "locale", "expected"),
    [
        ("transport_cancelled", "fr", "ICE 1 a été annulé (Portugal)."),
        ("connection_at_risk", "es", "Puede que pierdas tu conexión con ICE 1 (Portugal)."),
        ("settle_up", "fr", "Il reste des soldes ouverts dans Portugal."),
        ("poll_closed", "fr", "Le sondage de Portugal est terminé. Consulte le résultat."),
        ("trip_invite", "fr", "Tu as été invité à Portugal."),
        ("member_joined", "es", "Mia se ha unido a Portugal con un enlace."),
        ("member_joined", "fr", "Mia a rejoint Portugal via un lien."),
        (
            "check_in",
            "es",
            "El check-in online de tu tren de las 08:05 suele estar abierto ya (Portugal).",
        ),
        (
            "check_in",
            "fr",
            "L’enregistrement en ligne pour ton train de 08:05 est généralement ouvert (Portugal).",
        ),
        ("time_to_leave", "es", "Sal con tiempo para tu tren de las 08:05 (Portugal)."),
        ("time_to_leave", "fr", "Pars à temps pour ton train de 08:05 (Portugal)."),
        ("lodging_check_out", "es", "Hoy dejas Hotel Mar (Portugal)."),
        ("lodging_check_out", "fr", "Tu quittes Hotel Mar aujourd’hui (Portugal)."),
    ],
)
def test_es_fr_bodies_match_the_frontend_catalogs(kind: str, locale: str, expected: str) -> None:
    params = {
        "trip": "Portugal",
        "label": "ICE 1",
        "name": "Mia",
        "mode": "train",
        "time": "08:05",
        "place": "Hotel Mar",
    }
    assert render_push(kind, params, locale, "t")["body"] == expected


def test_spanish_and_french_texts_name_the_trip() -> None:
    for locale in ("es", "fr"):
        out = render_push("poll_started", {"trip": "Portugal"}, locale, "t")
        assert "Portugal" in out["body"]
        missing = render_push("poll_started", {}, locale, "t")
        assert "{" not in missing["body"]
