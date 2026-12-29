"""AI-extracted booking text is cleaned of U+0000 and lone surrogates before it is stored."""

from rumbo.bookings.extraction import validate_draft
from rumbo.bookings.extraction_schemas import BookingDraft, DetailItem


def test_extracted_text_loses_nul_and_lone_surrogates() -> None:
    draft = BookingDraft(
        type="other",
        provider="Pousada\x00 do Rio\udc00",
        confirmation_code="AB\x00C",
        start_location="Lis\x00boa",
        details=[DetailItem(key="note", value="Tick\x00et")],
    )
    out = validate_draft(draft)
    dumped = out.model_dump_json(exclude_none=True)
    assert out.provider == "Pousada do Rio"
    assert out.confirmation_code == "ABC"
    assert out.start_location == "Lisboa"
    assert "\\u0000" not in dumped and "\\udc00" not in dumped
