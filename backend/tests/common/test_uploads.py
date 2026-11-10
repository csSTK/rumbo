import pytest
from fastapi import HTTPException
from starlette.requests import Request

from rumbo.common.uploads import declared_length


def req(value: str | None) -> Request:
    headers = [] if value is None else [(b"content-length", value.encode("utf-8"))]
    return Request({"type": "http", "headers": headers})


def test_ascii_digits_and_missing() -> None:
    assert declared_length(req("123")) == 123
    assert declared_length(req(None)) is None


@pytest.mark.parametrize("value", ["", "-1", "1.5", "12a", "١٢٣", "²", " 5"])
def test_non_ascii_or_malformed_is_400(value: str) -> None:
    with pytest.raises(HTTPException) as e:
        declared_length(req(value))
    assert e.value.status_code == 400
