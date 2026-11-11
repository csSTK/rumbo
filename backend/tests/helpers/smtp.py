"""SMTP test doubles: in-process recorder, login authenticator and port holder."""

from email import message_from_bytes
from email.message import Message

from aiosmtpd.smtp import SMTP, AuthResult, Envelope, LoginPassword, Session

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


class Server:
    def __init__(self, port: int) -> None:
        self.port = port
