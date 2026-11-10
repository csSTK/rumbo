import re

from fastapi import HTTPException, Request, status

_ASCII_DIGITS = re.compile(r"[0-9]+")


def declared_length(request: Request) -> int | None:
    """The Content-Length as an int; only ASCII digits are valid (str.isdigit accepts more)."""
    declared = request.headers.get("content-length")
    if declared is None:
        return None
    if not _ASCII_DIGITS.fullmatch(declared):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid Content-Length")
    return int(declared)
