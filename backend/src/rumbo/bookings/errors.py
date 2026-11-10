from fastapi import HTTPException, status


class InboxNotConfigured(HTTPException):
    """503 INBOX_NOT_CONFIGURED: the server's IMAP_ADDRESS is missing or unusable."""

    def __init__(self, message: str) -> None:
        super().__init__(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=message)
        self.code = "INBOX_NOT_CONFIGURED"
