from datetime import date

import pytest

from rumbo.common.locales import SUPPORTED_LOCALES
from rumbo.integrations.email import render_document_expiry, render_magic_link
from rumbo.integrations.email.templates import _DOC_STRINGS, _STRINGS

URL = "https://rumbo.test/auth/verify?token=abc123"


@pytest.mark.parametrize("locale", SUPPORTED_LOCALES)
def test_every_supported_locale_has_a_template_for_each_mail(locale: str) -> None:
    assert locale in _STRINGS
    assert locale in _DOC_STRINGS
    assert set(_DOC_STRINGS[locale]["kinds"]) == set(_DOC_STRINGS["en"]["kinds"])


def test_magic_link_spanish() -> None:
    mail = render_magic_link(URL, "es")
    assert mail.subject == "Inicia sesión en Rumbo"
    assert "Usa este enlace" in mail.text
    assert URL in mail.text and URL in mail.html
    assert "Sign in" not in mail.text + mail.html + mail.subject
    assert "ignore" not in mail.text


def test_magic_link_french() -> None:
    mail = render_magic_link(URL, "fr")
    assert mail.subject == "Connecte-toi à Rumbo"
    assert "Utilise ce lien pour te connecter à Rumbo :" in mail.text
    assert URL in mail.text and URL in mail.html
    assert "Sign in" not in mail.text + mail.html + mail.subject
    assert "ignore this" not in mail.text


def test_magic_link_regional_tag_resolves() -> None:
    assert render_magic_link(URL, "fr-CA").subject == render_magic_link(URL, "fr").subject
    assert render_magic_link(URL, "es_MX").subject == render_magic_link(URL, "es").subject


def test_magic_link_unknown_language_falls_back_to_english() -> None:
    assert render_magic_link(URL, "xx").subject == render_magic_link(URL, "en").subject


def test_document_expiry_spanish_and_french_use_day_first_dates() -> None:
    d = date(2027, 1, 31)
    es = render_document_expiry("passport", d, 30, "es")
    fr = render_document_expiry("visa", d, 30, "fr")
    assert "pasaporte" in es.text and "31/01/2027" in es.text and "2027-01-31" not in es.text
    assert "visa" in fr.text and "31/01/2027" in fr.text
    assert "passport" not in es.text.lower()
    assert render_document_expiry("passport", d, 30, "fr").text.count("passeport") == 1
    assert "pasaporte" in es.html


def test_document_expiry_unknown_language_falls_back_to_english() -> None:
    d = date(2027, 1, 31)
    assert (
        render_document_expiry("passport", d, 7, "xx").subject
        == render_document_expiry("passport", d, 7, "en").subject
    )
