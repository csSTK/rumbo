from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from html import escape
from typing import Any

from rumbo.common.locales import resolve_locale

# integrations/ imports no feature (rumbo.common is shared), so the template takes a plain
# language tag and resolves it with `resolve_locale`; unknown tags give English.


@dataclass(frozen=True)
class RenderedMail:
    subject: str
    text: str
    html: str


_STRINGS = {
    "en": {
        "subject": "Sign in to Rumbo",
        "intro": "Use this link to sign in to Rumbo:",
        "button": "Sign in",
        "outro": (
            "The link works once and expires soon. If you did not ask for it, ignore this email."
        ),
    },
    "de": {
        "subject": "Anmelden bei Rumbo",
        "intro": "Mit diesem Link meldest du dich bei Rumbo an:",
        "button": "Anmelden",
        "outro": (
            "Der Link funktioniert nur einmal und läuft bald ab. "
            "Wenn du ihn nicht angefordert hast, ignoriere diese E-Mail."
        ),
    },
    "es": {
        "subject": "Inicia sesión en Rumbo",
        "intro": "Usa este enlace para iniciar sesión en Rumbo:",
        "button": "Iniciar sesión",
        "outro": (
            "El enlace solo funciona una vez y caduca pronto. "
            "Si no lo has solicitado, ignora este correo."
        ),
    },
    "fr": {
        "subject": "Connecte-toi à Rumbo",
        "intro": "Utilise ce lien pour te connecter à Rumbo\u00a0:",
        "button": "Se connecter",
        "outro": (
            "Le lien ne fonctionne qu’une seule fois et expire bientôt. "
            "Si tu ne l’as pas demandé, ignore cet e-mail."
        ),
    },
}


def render_magic_link(url: str, language: str = "en") -> RenderedMail:
    s = _STRINGS[resolve_locale(language)]
    safe_url = escape(url, quote=True)
    text = f"{s['intro']}\n\n{url}\n\n{s['outro']}\n"
    html = (
        f"<p>{s['intro']}</p>"
        f'<p><a href="{safe_url}">{s["button"]}</a></p>'
        f"<p>{escape(s['outro'])}</p>"
    )
    return RenderedMail(subject=s["subject"], text=text, html=html)


_DOC_STRINGS: dict[str, dict[str, Any]] = {
    "en": {
        "subject": "A document in your Rumbo vault expires soon",
        "body": "Your {kind} expires on {date} (in {days} days).",
        "outro": (
            "Open your document vault in Rumbo to check it. Details are not included in this email."
        ),
        "kinds": {
            "passport": "passport",
            "visa": "visa",
            "insurance": "insurance",
            "id_card": "ID card",
            "other": "document",
        },
    },
    "de": {
        "subject": "Ein Dokument in deinem Rumbo-Tresor läuft bald ab",
        "body": "Dein Dokument ({kind}) läuft am {date} ab (in {days} Tagen).",
        "outro": (
            "Öffne den Dokumententresor in Rumbo, um es zu prüfen. "
            "Details stehen aus Datenschutzgründen nicht in dieser E-Mail."
        ),
        "kinds": {
            "passport": "Reisepass",
            "visa": "Visum",
            "insurance": "Versicherung",
            "id_card": "Personalausweis",
            "other": "Dokument",
        },
    },
    "es": {
        "subject": "Un documento de tu caja fuerte de Rumbo caduca pronto",
        "body": "Tu documento ({kind}) caduca el {date} (en {days} días).",
        "outro": (
            "Abre tu caja fuerte de documentos en Rumbo para comprobarlo. "
            "Por privacidad, los detalles no se incluyen en este correo."
        ),
        "kinds": {
            "passport": "pasaporte",
            "visa": "visado",
            "insurance": "seguro",
            "id_card": "documento de identidad",
            "other": "documento",
        },
    },
    "fr": {
        "subject": "Un document de ton coffre Rumbo expire bientôt",
        "body": "Ton document ({kind}) expire le {date} (dans {days} jours).",
        "outro": (
            "Ouvre ton coffre de documents dans Rumbo pour le vérifier. "
            "Par souci de confidentialité, les détails ne figurent pas dans cet e-mail."
        ),
        "kinds": {
            "passport": "passeport",
            "visa": "visa",
            "insurance": "assurance",
            "id_card": "carte d’identité",
            "other": "document",
        },
    },
}


_DATE_FORMATS: dict[str, Callable[[date], str]] = {
    "en": lambda d: d.isoformat(),
    "de": lambda d: d.strftime("%d.%m.%Y"),
    "es": lambda d: d.strftime("%d/%m/%Y"),
    "fr": lambda d: d.strftime("%d/%m/%Y"),
}


def render_document_expiry(
    kind: str, expires_on: date, days_left: int, language: str = "en"
) -> RenderedMail:
    """Expiry reminder. Deliberately contains only the kind and date: never the title, number
    or file name of the document."""
    lang = resolve_locale(language)
    s = _DOC_STRINGS[lang]
    kinds: dict[str, str] = s["kinds"]
    date_text = _DATE_FORMATS[lang](expires_on)
    body = s["body"].format(kind=kinds.get(kind, kinds["other"]), date=date_text, days=days_left)
    outro = str(s["outro"])
    return RenderedMail(
        subject=str(s["subject"]),
        text=f"{body}\n\n{outro}\n",
        html=f"<p>{escape(body)}</p><p>{escape(outro)}</p>",
    )
