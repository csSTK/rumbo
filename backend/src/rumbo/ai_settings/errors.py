from fastapi import status

from rumbo.common.errors import CodedHTTPException


class AiError(CodedHTTPException):
    """AI-feature HTTP error with its own machine-readable code."""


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
