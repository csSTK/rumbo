import logging
from datetime import date

import pytest

from rumbo.integrations.email.imap import ImapConfig, ImapError, ImapMailbox, MessageRef

CONFIG = ImapConfig(
    host="imap.example.com",
    port=993,
    user="bot",
    password="s3cret-pw",  # noqa: S106 folder="INBOX"
)


class FakeImap4:
    """Just enough of imaplib.IMAP4_SSL: a folder of {uid: (raw, flags)}."""

    def __init__(self, messages: dict[int, bytes]) -> None:
        self.messages = messages
        self.seen: set[int] = set()
        self.old: set[int] = set()
        self.deleted: set[int] = set()
        self.calls: list[tuple[str, tuple[object, ...]]] = []
        self.logged_out = False
        self.fail_login = False

    def login(self, user: str, password: str) -> tuple[str, list[bytes]]:
        self.calls.append(("login", (user, password)))
        if self.fail_login:
            raise OSError(f"auth failed for {password}")
        return "OK", [b"ok"]

    def select(self, folder: str, readonly: bool = False) -> tuple[str, list[bytes]]:
        self.calls.append(("select", (folder, readonly)))
        return "OK", [b"1"]

    def logout(self) -> tuple[str, list[bytes]]:
        self.logged_out = True
        return "BYE", [b""]

    def uid(self, command: str, *args: str) -> tuple[str, list[object]]:
        self.calls.append((command, args))
        if command == "SEARCH" and args[0] == "SEEN":
            assert args[1] == "BEFORE"
            self.search_before = args[2]
            uids = [u for u in self.old if u in self.seen and u not in self.deleted]
            return "OK", [b" ".join(str(u).encode() for u in uids)]
        if command == "STORE" and args[1:] == ("+FLAGS", r"(\Deleted)"):
            self.deleted.update(int(x) for x in args[0].split(","))
            return "OK", [b"ok"]
        if command == "EXPUNGE":
            gone = {int(x) for x in args[0].split(",")}
            assert gone <= self.deleted  # UID EXPUNGE only touches what we flagged
            for u in gone:
                self.messages.pop(u, None)
            return "OK", [b"ok"]
        if command == "SEARCH":
            uids = [u for u in self.messages if u not in self.seen]
            return "OK", [b" ".join(str(u).encode() for u in uids)]
        if command == "FETCH":
            uid_set, spec = args
            if "RFC822.SIZE" in spec:
                lines: list[object] = [
                    f"{i} (UID {u} RFC822.SIZE {len(self.messages[u])})".encode()
                    for i, u in enumerate((int(x) for x in uid_set.split(",")), 1)
                ]
                return "OK", lines
            u = int(uid_set)
            raw = self.messages[u]
            return "OK", [(f"1 (UID {u} BODY[] {{{len(raw)}}}".encode(), raw), b")"]
        if command == "STORE":
            assert args[1:] == ("+FLAGS", r"(\Seen)")
            self.seen.add(int(args[0]))
            return "OK", [b"ok"]
        raise AssertionError(command)


def mailbox(fake: FakeImap4) -> ImapMailbox:
    return ImapMailbox(CONFIG, client_factory=lambda host, port: fake)


async def test_lists_unseen_with_sizes_without_downloading_bodies() -> None:
    fake = FakeImap4({3: b"a" * 10, 7: b"b" * 2000})
    fake.seen.add(3)
    fake.messages[9] = b"c" * 5
    async with mailbox(fake) as box:
        refs = await box.list_unseen()
    assert refs == [MessageRef(uid="7", size=2000), MessageRef(uid="9", size=5)]
    assert not [c for c in fake.calls if c[0] == "FETCH" and "BODY" in str(c[1])]
    assert fake.logged_out


async def test_empty_mailbox_lists_nothing() -> None:
    async with mailbox(FakeImap4({})) as box:
        assert await box.list_unseen() == []


async def test_fetch_raw_peeks_and_returns_exact_bytes() -> None:
    raw = b"Subject: hi\r\n\r\nbody)\r\n"
    fake = FakeImap4({4: raw})
    async with mailbox(fake) as box:
        assert await box.fetch_raw("4") == raw
    fetch = [c for c in fake.calls if c[0] == "FETCH"][0]
    assert "PEEK" in str(fetch[1])  # fetching alone must not set \Seen
    assert fake.seen == set()


async def test_mark_seen_sets_the_flag() -> None:
    fake = FakeImap4({4: b"x"})
    async with mailbox(fake) as box:
        await box.mark_seen("4")
    assert fake.seen == {4}


async def test_uid_must_be_digits() -> None:
    async with mailbox(FakeImap4({4: b"x"})) as box:
        with pytest.raises(ImapError):
            await box.fetch_raw("4 STORE 1")
        with pytest.raises(ImapError):
            await box.mark_seen("*")


async def test_selects_the_configured_folder_writable() -> None:
    fake = FakeImap4({})
    async with mailbox(fake):
        pass
    assert ("select", ("INBOX", False)) in fake.calls


async def test_login_failure_raises_and_never_logs_the_password(
    caplog: pytest.LogCaptureFixture,
) -> None:
    fake = FakeImap4({})
    fake.fail_login = True
    caplog.set_level(logging.DEBUG)
    with pytest.raises(ImapError) as exc:
        async with mailbox(fake):
            pass
    assert "s3cret-pw" not in str(exc.value)
    assert "s3cret-pw" not in caplog.text
    assert "s3cret-pw" not in repr(CONFIG)


def test_default_factory_is_tls_only() -> None:
    import imaplib
    from unittest.mock import patch

    from rumbo.integrations.email.imap import default_client_factory

    with patch.object(imaplib, "IMAP4_SSL") as ssl_cls:
        default_client_factory("imap.example.com", 993)
    ssl_cls.assert_called_once()
    assert ssl_cls.call_args.args[:2] == ("imap.example.com", 993)
    assert ssl_cls.call_args.kwargs["ssl_context"] is not None


async def test_lists_seen_mails_before_a_date_using_an_english_month() -> None:
    fake = FakeImap4({1: b"a", 2: b"b", 3: b"c"})
    fake.seen = {1, 2}
    fake.old = {1, 3}
    async with mailbox(fake) as box:
        assert await box.list_seen_before(date(2026, 10, 5)) == ["1"]
    assert fake.search_before == "05-Oct-2026"


async def test_delete_flags_and_expunges_only_the_given_uids() -> None:
    fake = FakeImap4({1: b"a", 2: b"b", 3: b"c"})
    async with mailbox(fake) as box:
        await box.delete(["1", "3"])
    assert fake.deleted == {1, 3}
    assert set(fake.messages) == {2}


async def test_delete_nothing_sends_no_commands() -> None:
    fake = FakeImap4({1: b"a"})
    async with mailbox(fake) as box:
        await box.delete([])
    assert not [c for c in fake.calls if c[0] in ("STORE", "EXPUNGE")]


async def test_delete_rejects_a_malformed_uid() -> None:
    async with mailbox(FakeImap4({1: b"a"})) as box:
        with pytest.raises(ImapError):
            await box.delete(["1", "2:*"])
