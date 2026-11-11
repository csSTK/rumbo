from fastapi import status

from rumbo.common.errors import CodedHTTPException


class InboxNotConfigured(CodedHTTPException):
    """503 INBOX_NOT_CONFIGURED: the server's IMAP_ADDRESS is missing or unusable."""

    def __init__(self, message: str) -> None:
        super().__init__(status.HTTP_503_SERVICE_UNAVAILABLE, "INBOX_NOT_CONFIGURED", message)
