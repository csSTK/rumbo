from dataclasses import dataclass
from datetime import date
from html import escape
from typing import Any

# integrations/ imports no feature, so the template takes a plain language code.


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
}


def render_magic_link(url: str, language: str = "en") -> RenderedMail:
    s = _STRINGS.get(language, _STRINGS["en"])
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
}


def render_document_expiry(
    kind: str, expires_on: date, days_left: int, language: str = "en"
) -> RenderedMail:
    """Expiry reminder. Deliberately contains only the kind and date: never the title, number
    or file name of the document."""
    lang = language if language in _DOC_STRINGS else "en"
    s = _DOC_STRINGS[lang]
    kinds: dict[str, str] = s["kinds"]
    date_text = expires_on.strftime("%d.%m.%Y") if lang == "de" else expires_on.isoformat()
    body = s["body"].format(kind=kinds.get(kind, kinds["other"]), date=date_text, days=days_left)
    outro = str(s["outro"])
    return RenderedMail(
        subject=str(s["subject"]),
        text=f"{body}\n\n{outro}\n",
        html=f"<p>{escape(body)}</p><p>{escape(outro)}</p>",
    )
