"""The hand-written upload request body must match the fields the router parses."""

from typing import Any

from rumbo.documents.router import _UPLOAD_BODY, _UploadFields


def _published() -> dict[str, Any]:
    body: Any = _UPLOAD_BODY["requestBody"]
    return body["content"]["multipart/form-data"]["schema"]  # type: ignore[no-any-return]


def _model() -> dict[str, Any]:
    return _UploadFields.model_json_schema()


def _type_of(prop: dict[str, Any]) -> tuple[str | None, str | None, Any]:
    options = [o for o in prop.get("anyOf", [prop]) if o.get("type") != "null"]
    assert len(options) == 1
    return options[0].get("type"), options[0].get("format"), options[0].get("enum")


def test_published_fields_are_the_model_fields_plus_file() -> None:
    assert set(_published()["properties"]) == set(_model()["properties"]) | {"file"}


def test_published_required_fields_match_the_model() -> None:
    assert set(_published()["required"]) == set(_model()["required"]) | {"file"}


def test_published_field_types_match_the_model() -> None:
    published, model = _published()["properties"], _model()["properties"]
    for name, prop in model.items():
        assert _type_of(published[name]) == _type_of(prop), name


def test_published_title_length_limits_match_the_model() -> None:
    title = _model()["properties"]["title"]
    published = _published()["properties"]["title"]
    assert (published.get("minLength"), published.get("maxLength")) == (
        title["minLength"],
        title["maxLength"],
    )
