"""SmtpMailer tls/starttls modes against an in-process server with a throwaway self-signed cert."""

import asyncio
import datetime
import ipaddress
import socket
import ssl
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
from aiosmtpd.smtp import SMTP
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from rumbo.integrations.email import MailError, SmtpMailer
from tests.helpers.smtp import Recorder, Server, _authenticator


@pytest.fixture(autouse=True)
def _no_slow_fqdn_lookup(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(socket, "getfqdn", lambda *_a, **_k: "localhost")


@pytest.fixture
def recorder() -> Recorder:
    return Recorder()


@pytest.fixture(scope="module")
def cert_files(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """Self-signed cert for 127.0.0.1, generated per run in a temp dir (never committed)."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = datetime.datetime.now(datetime.UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    d = tmp_path_factory.mktemp("smtp-cert")
    cert_path, key_path = d / "cert.pem", d / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return cert_path, key_path


@pytest.fixture
def server_ctx(cert_files: tuple[Path, Path]) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(*map(str, cert_files))
    return ctx


@pytest.fixture(autouse=True)
def _trust_self_signed(monkeypatch: pytest.MonkeyPatch, cert_files: tuple[Path, Path]) -> None:
    # The mailer verifies certificates; trust only our throwaway cert via the default CA path.
    monkeypatch.setenv("SSL_CERT_FILE", str(cert_files[0]))
    monkeypatch.setenv("SSL_CERT_DIR", str(cert_files[0].parent / "none"))


async def _serve(
    recorder: Recorder, ctx: ssl.SSLContext, *, implicit_tls: bool
) -> tuple[asyncio.Server, int]:
    loop = asyncio.get_running_loop()

    def factory() -> SMTP:
        return SMTP(
            recorder,
            authenticator=_authenticator,
            auth_required=False,
            auth_require_tls=False,
            tls_context=None if implicit_tls else ctx,
            require_starttls=not implicit_tls,
            loop=loop,
        )

    server = await loop.create_server(factory, "127.0.0.1", 0, ssl=ctx if implicit_tls else None)
    return server, server.sockets[0].getsockname()[1]


@pytest.fixture
async def starttls_server(recorder: Recorder, server_ctx: ssl.SSLContext) -> AsyncIterator[Server]:
    server, port = await _serve(recorder, server_ctx, implicit_tls=False)
    try:
        yield Server(port)
    finally:
        server.close()
        await server.wait_closed()


@pytest.fixture
async def tls_server(recorder: Recorder, server_ctx: ssl.SSLContext) -> AsyncIterator[Server]:
    server, port = await _serve(recorder, server_ctx, implicit_tls=True)
    try:
        yield Server(port)
    finally:
        server.close()
        await server.wait_closed()


def _mailer(server: Server, tls: str) -> SmtpMailer:
    return SmtpMailer(
        host="127.0.0.1",
        port=server.port,
        sender="Rumbo <login@rumbo.test>",
        tls=tls,
        timeout=3,
    )


async def _send(mailer: SmtpMailer) -> None:
    await mailer.send(to="a@example.com", subject="s", text="t", html="<p>t</p>")


async def test_starttls_mode_upgrades_connection(
    starttls_server: Server, recorder: Recorder
) -> None:
    await _send(_mailer(starttls_server, "starttls"))
    assert len(recorder.messages) == 1


async def test_tls_mode_uses_implicit_tls(tls_server: Server, recorder: Recorder) -> None:
    await _send(_mailer(tls_server, "tls"))
    assert len(recorder.messages) == 1


async def test_none_mode_refused_by_starttls_only_server(
    starttls_server: Server, recorder: Recorder
) -> None:
    with pytest.raises(MailError):
        await _send(_mailer(starttls_server, "none"))
    assert recorder.messages == []


async def test_starttls_mode_fails_against_plain_server(
    smtp_plain: Server, recorder: Recorder
) -> None:
    with pytest.raises(MailError):
        await _send(_mailer(smtp_plain, "starttls"))
    assert recorder.messages == []


async def test_tls_mode_fails_against_plain_server(smtp_plain: Server, recorder: Recorder) -> None:
    with pytest.raises(MailError):
        await _send(_mailer(smtp_plain, "tls"))
    assert recorder.messages == []


async def test_starttls_mode_fails_against_implicit_tls_server(tls_server: Server) -> None:
    with pytest.raises(MailError):
        await _send(_mailer(tls_server, "starttls"))


async def test_untrusted_certificate_is_rejected(
    starttls_server: Server, monkeypatch: pytest.MonkeyPatch, recorder: Recorder
) -> None:
    monkeypatch.delenv("SSL_CERT_FILE")
    with pytest.raises(MailError):
        await _send(_mailer(starttls_server, "starttls"))
    assert recorder.messages == []


@pytest.fixture
async def smtp_plain(recorder: Recorder) -> AsyncIterator[Server]:
    loop = asyncio.get_running_loop()
    server = await loop.create_server(lambda: SMTP(recorder, loop=loop), "127.0.0.1", 0)
    try:
        yield Server(server.sockets[0].getsockname()[1])
    finally:
        server.close()
        await server.wait_closed()
