"""IMAP mailbox adapter over stdlib `imaplib` (sync calls run in a worker thread).

Generic: lists unseen messages with their sizes, fetches one raw message, flags it \\Seen and
deletes old \\Seen messages (UID EXPUNGE, only the uids given).
It knows nothing about users or bookings. TLS is always on (`IMAP4_SSL`, certificate and host
verified); there is no plaintext option. The password is never logged or put into errors.
Bodies are fetched with BODY.PEEK so reading alone never changes flags.
"""

import asyncio
import contextlib
import imaplib
import re
import ssl
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date
from types import TracebackType
from typing import Any, Protocol

from rumbo.config import Settings


class ImapError(Exception):
    """Mailbox failure; the message never contains credentials."""


@dataclass(frozen=True)
class ImapConfig:
    host: str
    port: int
    user: str
    password: str = field(repr=False)
    folder: str = "INBOX"


@dataclass(frozen=True)
class MessageRef:
    uid: str
    size: int


class _Client(Protocol):
    def login(self, user: str, password: str) -> Any: ...
    def select(self, mailbox: str = ..., readonly: bool = ...) -> Any: ...
    def uid(self, command: str, *args: str) -> Any: ...
    def logout(self) -> Any: ...


ClientFactory = Callable[[str, int], _Client]


def default_client_factory(host: str, port: int) -> _Client:
    return imaplib.IMAP4_SSL(host, port, ssl_context=ssl.create_default_context(), timeout=30)


_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_UID_RE = re.compile(r"\d{1,20}")
_FETCH_RE = re.compile(rb"UID (\d+)\b.*?RFC822\.SIZE (\d+)|RFC822\.SIZE (\d+).*?UID (\d+)", re.S)


def _check_uid(uid: str) -> str:
    if not _UID_RE.fullmatch(uid):
        raise ImapError("invalid message uid")
    return uid


def _ok(result: tuple[str, list[Any]], what: str) -> list[Any]:
    status, data = result
    if status != "OK":
        raise ImapError(f"IMAP {what} failed")
    return data


class ImapMailbox:
    """`async with ImapMailbox(config) as box:` logs in, selects the folder and logs out."""

    def __init__(self, config: ImapConfig, client_factory: ClientFactory = default_client_factory):
        self._config = config
        self._factory = client_factory
        self._client: _Client | None = None

    async def __aenter__(self) -> "ImapMailbox":
        try:
            await asyncio.to_thread(self._open)
        except ImapError:
            raise
        except Exception as exc:
            # Only the exception type: library messages could echo the login command.
            raise ImapError(f"IMAP connection failed ({type(exc).__name__})") from None
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        client, self._client = self._client, None
        if client is not None:
            with contextlib.suppress(Exception):  # best effort, the connection is going away
                await asyncio.to_thread(client.logout)

    def _open(self) -> None:
        client = self._factory(self._config.host, self._config.port)
        self._client = client
        client.login(self._config.user, self._config.password)
        _ok(client.select(self._config.folder, False), "select")

    def _require(self) -> _Client:
        if self._client is None:
            raise ImapError("mailbox is not open")
        return self._client

    async def list_unseen(self) -> list[MessageRef]:
        return await self._call(self._list_unseen)

    def _list_unseen(self) -> list[MessageRef]:
        client = self._require()
        found = _ok(client.uid("SEARCH", "UNSEEN"), "search")
        uids = [u.decode() for u in (found[0] or b"").split()]
        if not uids:
            return []
        data = _ok(client.uid("FETCH", ",".join(uids), "(RFC822.SIZE)"), "fetch size")
        sizes: dict[str, int] = {}
        for item in data:
            line = item[0] if isinstance(item, tuple) else item
            if not isinstance(line, bytes):
                continue
            m = _FETCH_RE.search(line)
            if m:
                uid = (m.group(1) or m.group(4)).decode()
                sizes[uid] = int(m.group(2) or m.group(3))
        # A message without a reported size is not listed: we never fetch what we cannot bound.
        return [MessageRef(uid=u, size=sizes[u]) for u in uids if u in sizes]

    async def fetch_raw(self, uid: str) -> bytes:
        _check_uid(uid)
        return await self._call(lambda: self._fetch_raw(uid))

    def _fetch_raw(self, uid: str) -> bytes:
        data = _ok(self._require().uid("FETCH", uid, "(BODY.PEEK[])"), "fetch")
        for item in data:
            if isinstance(item, tuple) and isinstance(item[1], bytes):
                return item[1]
        raise ImapError("message not found")

    async def mark_seen(self, uid: str) -> None:
        _check_uid(uid)
        await self._call(
            lambda: _ok(self._require().uid("STORE", uid, "+FLAGS", r"(\Seen)"), "store")
        )

    async def list_seen_before(self, before: date) -> list[str]:
        """UIDs of \\Seen messages whose arrival (internal) date is before `before`."""
        return await self._call(lambda: self._list_seen_before(before))

    def _list_seen_before(self, before: date) -> list[str]:
        # IMAP dates use English month abbreviations whatever the locale.
        day = f"{before.day:02d}-{_MONTHS[before.month - 1]}-{before.year}"
        found = _ok(self._require().uid("SEARCH", "SEEN", "BEFORE", day), "search")
        return [u.decode() for u in (found[0] or b"").split()]

    async def delete(self, uids: list[str]) -> None:
        """Flags the messages \\Deleted and expunges exactly them (UID EXPUNGE, RFC 4315)."""
        for uid in uids:
            _check_uid(uid)
        if not uids:
            return
        uid_set = ",".join(uids)

        def run() -> None:
            client = self._require()
            _ok(client.uid("STORE", uid_set, "+FLAGS", r"(\Deleted)"), "store")
            _ok(client.uid("EXPUNGE", uid_set), "expunge")

        await self._call(run)

    @staticmethod
    async def _call[T](func: Callable[[], T]) -> T:
        try:
            return await asyncio.to_thread(func)
        except ImapError:
            raise
        except Exception as exc:
            raise ImapError(f"IMAP command failed ({type(exc).__name__})") from None


def get_mailbox(settings: Settings) -> ImapMailbox | None:
    """A mailbox for the settings, or None when IMAP is not configured."""
    if not settings.imap_host or not settings.imap_user or settings.imap_password is None:
        return None
    return ImapMailbox(
        ImapConfig(
            settings.imap_host,
            settings.imap_port,
            settings.imap_user,
            settings.imap_password.get_secret_value(),
            settings.imap_folder,
        )
    )
