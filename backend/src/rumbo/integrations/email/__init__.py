from rumbo.integrations.email.smtp import MailError, SmtpMailer, TlsMode, get_mailer
from rumbo.integrations.email.templates import (
    RenderedMail,
    render_document_expiry,
    render_magic_link,
)

__all__ = [
    "MailError",
    "RenderedMail",
    "SmtpMailer",
    "TlsMode",
    "get_mailer",
    "render_document_expiry",
    "render_magic_link",
]
