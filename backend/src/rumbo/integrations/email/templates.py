from dataclasses import dataclass
from html import escape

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
