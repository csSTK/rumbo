"""Personal forwarding address for booking emails: the server mailbox with the user's token as
plus-address, e.g. `trips+<token>@example.com`. Pure; the token and mailbox come from the caller."""

from rumbo.bookings.errors import InboxNotConfigured

_NOT_SET = "IMAP_ADDRESS is not set on this server, so forwarding addresses are unavailable."
_MALFORMED = (
    "IMAP_ADDRESS must be a plain mailbox address (e.g. trips@example.com) without '+' "
    "in the local part."
)


def forwarding_address(inbox_token: str, imap_address: str | None) -> str:
    if not imap_address:
        raise InboxNotConfigured(_NOT_SET)
    local, at, domain = imap_address.partition("@")
    valid = (
        bool(at)
        and bool(local)
        and bool(domain)
        and "@" not in domain
        and "+" not in local
        and not any(ch.isspace() for ch in imap_address)
    )
    if not valid:
        raise InboxNotConfigured(_MALFORMED)
    return f"{local}+{inbox_token}@{domain}"
