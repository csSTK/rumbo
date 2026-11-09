import logging
from email.message import EmailMessage
from typing import Literal

import aiosmtplib

from rumbo.config import Settings, get_settings

logger = logging.getLogger(__name__)

TlsMode = Literal["none", "starttls", "tls"]


class MailError(Exception):
    """Sending failed. The message never contains credentials."""


class SmtpMailer:
    """Sends mail over SMTP. The password is never logged, repr'd or put into errors."""

    def __init__(
        self,
        *,
        host: str,
        port: int,
        sender: str,
        tls: TlsMode = "starttls",
        username: str | None = None,
        password: str | None = None,
        timeout: float = 10,
    ) -> None:
        self._host = host
        self._port = port
        self._sender = sender
        self._tls = tls
        self._username = username
        self._password = password
        self._timeout = timeout

    def __repr__(self) -> str:
        return f"SmtpMailer(host={self._host!r}, port={self._port}, tls={self._tls!r})"

    async def send(self, *, to: str, subject: str, text: str, html: str) -> None:
        msg = EmailMessage()
        msg["From"] = self._sender
        msg["To"] = to
        msg["Subject"] = subject
        msg.set_content(text)
        msg.add_alternative(html, subtype="html")
        try:
            await aiosmtplib.send(
                msg,
                hostname=self._host,
                port=self._port,
                username=self._username,
                password=self._password,
                use_tls=self._tls == "tls",
                start_tls=True if self._tls == "starttls" else False,
                timeout=self._timeout,
            )
        except (aiosmtplib.SMTPException, OSError) as exc:
            # Log only the exception type: messages may echo server replies or addresses.
            logger.warning("SMTP send failed: %s", type(exc).__name__)
            raise MailError(f"could not send mail ({type(exc).__name__})") from None


def get_mailer(settings: Settings | None = None) -> SmtpMailer:
    s = settings or get_settings()
    return SmtpMailer(
        host=s.smtp_host,
        port=s.smtp_port,
        sender=s.smtp_from,
        tls=s.smtp_tls,
        username=s.smtp_user or None,
        password=s.smtp_password.get_secret_value() if s.smtp_password else None,
    )
