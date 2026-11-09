import asyncio
import logging
import socket
from collections.abc import AsyncIterator
from email import message_from_bytes
from email.message import Message

import pytest
from aiosmtpd.smtp import SMTP, AuthResult, Envelope, LoginPassword, Session

from rumbo.integrations.email import MailError, SmtpMailer
from rumbo.integrations.email.templates import render_magic_link

PASSWORD = "hunter2-very-secret"  # noqa: S105


class Recorder:
    def __init__(self) -> None:
        self.messages: list[tuple[Envelope, Message]] = []

    async def handle_DATA(self, server: SMTP, session: Session, envelope: Envelope) -> str:  # noqa: N802
        assert envelope.content is not None
        raw = envelope.content if isinstance(envelope.content, bytes) else envelope.content.encode()
        self.messages.append((envelope, message_from_bytes(raw)))
        return "250 OK"


def _authenticator(
    server: SMTP, session: Session, envelope: Envelope, mechanism: str, auth_data: object
) -> AuthResult:
    assert isinstance(auth_data, LoginPassword)
    ok = auth_data.login == b"user" and auth_data.password == PASSWORD.encode()
    return AuthResult(success=ok)


@pytest.fixture(autouse=True)
def _no_slow_fqdn_lookup(monkeypatch: pytest.MonkeyPatch) -> None:
    # aiosmtpd and aiosmtplib resolve the local FQDN, which can take seconds offline.
    monkeypatch.setattr(socket, "getfqdn", lambda *_a, **_k: "localhost")


@pytest.fixture
def recorder() -> Recorder:
    return Recorder()


class Server:
    def __init__(self, port: int) -> None:
        self.port = port


@pytest.fixture
async def smtp_server(recorder: Recorder) -> AsyncIterator[Server]:
    loop = asyncio.get_running_loop()

    def factory() -> SMTP:
        return SMTP(
            recorder,
            authenticator=_authenticator,
            auth_required=False,
            auth_require_tls=False,
            loop=loop,
        )

    server = await loop.create_server(factory, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        yield Server(port)
    finally:
        server.close()
        await server.wait_closed()


def _mailer(controller: Server, **kw: object) -> SmtpMailer:
    port = controller.port
    params: dict[str, object] = {
        "host": "127.0.0.1",
        "port": port,
        "sender": "Rumbo <login@rumbo.test>",
        "tls": "none",
    }
    params.update(kw)
    return SmtpMailer(**params)  # type: ignore[arg-type]


async def test_sends_multipart_message(smtp_server: Server, recorder: Recorder) -> None:
    mailer = _mailer(smtp_server)
    await mailer.send(
        to="anna@example.com", subject="Hi", text="plain body", html="<p>html body</p>"
    )
    assert len(recorder.messages) == 1
    envelope, msg = recorder.messages[0]
    assert envelope.rcpt_tos == ["anna@example.com"]
    assert envelope.mail_from == "login@rumbo.test"
    assert msg["Subject"] == "Hi"
    assert msg["To"] == "anna@example.com"
    parts = {
        p.get_content_type(): p.get_payload(decode=True) for p in msg.walk() if not p.is_multipart()
    }
    assert b"plain body" in parts["text/plain"]
    assert b"html body" in parts["text/html"]


async def test_authenticates_when_credentials_given(
    smtp_server: Server, recorder: Recorder
) -> None:
    mailer = _mailer(smtp_server, username="user", password=PASSWORD)
    await mailer.send(to="a@example.com", subject="s", text="t", html="<p>t</p>")
    assert len(recorder.messages) == 1


async def test_wrong_credentials_raise_mail_error(smtp_server: Server) -> None:
    mailer = _mailer(smtp_server, username="user", password="wrong", timeout=2)  # noqa: S106
    with pytest.raises(MailError):
        await mailer.send(to="a@example.com", subject="s", text="t", html="<p>t</p>")


async def test_unreachable_server_raises_mail_error() -> None:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    mailer = SmtpMailer(host="127.0.0.1", port=port, sender="x@rumbo.test", tls="none", timeout=2)
    with pytest.raises(MailError):
        await mailer.send(to="a@example.com", subject="s", text="t", html="<p>t</p>")


async def test_no_credentials_in_logs_or_errors(
    smtp_server: Server, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    mailer = _mailer(smtp_server, username="user", password="wrong-" + PASSWORD, timeout=2)
    with pytest.raises(MailError) as exc:
        await mailer.send(to="a@example.com", subject="s", text="t", html="<p>t</p>")
    ok = _mailer(smtp_server, username="user", password=PASSWORD)
    await ok.send(to="a@example.com", subject="s", text="t", html="<p>t</p>")
    assert PASSWORD not in caplog.text
    assert PASSWORD not in str(exc.value)
    assert PASSWORD not in repr(mailer)
    assert PASSWORD not in repr(ok)


def test_magic_link_templates_en_and_de() -> None:
    url = "https://rumbo.test/auth/verify?token=abc123"
    en = render_magic_link(url, "en")
    de = render_magic_link(url, "de")
    for mail in (en, de):
        assert url in mail.text
        assert url in mail.html
        assert mail.subject
    assert en.subject != de.subject
    assert "Sign in" in en.subject
    assert "Anmeld" in de.subject


def test_magic_link_unknown_language_falls_back_to_english() -> None:
    assert (
        render_magic_link("https://x.test/t", "fr").subject
        == render_magic_link("https://x.test/t", "en").subject
    )


def test_magic_link_html_escapes_url() -> None:
    mail = render_magic_link('https://x.test/?a=1&b="2"', "en")
    assert "&amp;" in mail.html
    assert '"2"' not in mail.html


def test_document_expiry_templates_en_and_de() -> None:
    from datetime import date

    from rumbo.integrations.email import render_document_expiry

    d = date(2027, 1, 31)
    en = render_document_expiry("passport", d, 30, "en")
    de = render_document_expiry("passport", d, 30, "de")
    assert "passport" in en.text.lower() and "2027-01-31" in en.text and "30" in en.text
    assert "Reisepass" in de.text and "31.01.2027" in de.text
    assert en.subject != de.subject
    assert "passport" in en.html.lower()


def test_document_expiry_unknown_language_and_kind_fall_back() -> None:
    from datetime import date

    from rumbo.integrations.email import render_document_expiry

    d = date(2027, 1, 31)
    assert (
        render_document_expiry("passport", d, 7, "fr").subject
        == render_document_expiry("passport", d, 7, "en").subject
    )
    assert render_document_expiry("weird", d, 7, "en").text
