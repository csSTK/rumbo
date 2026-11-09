from fastapi import HTTPException, status


class AiError(HTTPException):
    """HTTP error that carries its own machine-readable code (see common/errors.py)."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(status_code=status_code, detail=message)
        self.code = code


class AiKeyRequired(AiError):
    def __init__(self) -> None:
        super().__init__(
            status.HTTP_403_FORBIDDEN,
            "AI_KEY_REQUIRED",
            "Add your API key in the AI settings to use this feature.",
        )


class AiDailyLimitReached(AiError):
    def __init__(self) -> None:
        super().__init__(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "AI_DAILY_LIMIT",
            "Daily limit for this AI feature reached. Try again tomorrow.",
        )
