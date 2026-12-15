"""file_text: uploaded plan files to text, with the byte, page and character caps."""

import io

import pytest
from pypdf import PdfWriter

from rumbo.planner import file_text
from rumbo.planner.file_text import FileTextError, file_to_text


def text_pdf(*pages: str) -> bytes:
    """A small valid PDF with one line of Helvetica text per page, built by hand."""
    objs: list[bytes] = []
    n = len(pages)
    kids = " ".join(f"{3 + 2 * i} 0 R" for i in range(n))
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(f"<< /Type /Pages /Kids [{kids}] /Count {n} >>".encode())
    font = 3 + 2 * n
    for i, line in enumerate(pages):
        content_id = 4 + 2 * i
        objs.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content_id} 0 R "
            f"/Resources << /Font << /F1 {font} 0 R >> >> >>".encode()
        )
        stream = f"BT /F1 12 Tf 72 700 Td ({line}) Tj ET".encode()
        objs.append(b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream")
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, start=1):
        offsets.append(out.tell())
        out.write(b"%d 0 obj\n" % i + body + b"\nendobj\n")
    xref = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1))
    for off in offsets:
        out.write(b"%010d 00000 n \n" % off)
    out.write(
        b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    )
    return out.getvalue()


def blank_pdf(pages: int = 1, password: str | None = None) -> bytes:
    w = PdfWriter()
    for _ in range(pages):
        w.add_blank_page(612, 792)
    if password:
        w.encrypt(password)
    out = io.BytesIO()
    w.write(out)
    return out.getvalue()


async def code_of(name: str | None, data: bytes) -> tuple[str, int]:
    with pytest.raises(FileTextError) as exc:
        await file_to_text(name, data)
    return exc.value.code, exc.value.status


async def test_text_pdf_is_extracted() -> None:
    text = await file_to_text("plan.pdf", text_pdf("Day 1 Lisbon", "Day 2 Sintra"))
    assert "Day 1 Lisbon" in text and "Day 2 Sintra" in text


async def test_txt_and_md_are_decoded_and_stripped() -> None:
    assert await file_to_text("a.txt", b"  Day 1: Porto \n") == "Day 1: Porto"
    assert await file_to_text("A.MD", "# Plan\nCafé".encode()) == "# Plan\nCafé"


async def test_utf8_bom_is_removed() -> None:
    assert await file_to_text("a.txt", b"\xef\xbb\xbfDay 1") == "Day 1"


async def test_invalid_utf8_bytes_are_replaced() -> None:
    assert await file_to_text("a.txt", b"Caf\xe9 Lisboa") == "Caf� Lisboa"


async def test_empty_text_file_is_refused() -> None:
    assert await code_of("a.txt", b" \n\t ") == ("import_text_empty", 422)


@pytest.mark.parametrize("name", ["photo.jpg", "plan.docx", "plan", None, "plan.txt.exe"])
async def test_other_types_are_415(name: str | None) -> None:
    assert await code_of(name, b"text") == (file_text.UNSUPPORTED_FILE_TYPE, 415)


async def test_file_over_the_byte_cap_is_413() -> None:
    data = b"a" * (file_text.MAX_FILE_BYTES + 1)
    assert await code_of("a.txt", data) == (file_text.FILE_TOO_LARGE, 413)


async def test_text_over_the_character_cap_is_413() -> None:
    over = b"a" * (file_text.MAX_EXTRACTED_CHARS + 1)
    assert await code_of("a.txt", over) == (file_text.TEXT_TOO_LONG, 413)
    assert len(await file_to_text("a.txt", over[:-1])) == file_text.MAX_EXTRACTED_CHARS


async def test_pdf_without_the_magic_is_invalid() -> None:
    assert await code_of("a.pdf", b"not a pdf at all") == (file_text.PDF_INVALID, 422)


async def test_malformed_pdf_is_invalid() -> None:
    assert await code_of("a.pdf", b"%PDF-1.4\n1 0 obj << garbage") == (file_text.PDF_INVALID, 422)


async def test_encrypted_pdf_has_its_own_code() -> None:
    pdf = blank_pdf(password="secret")  # noqa: S106
    assert await code_of("a.pdf", pdf) == (file_text.PDF_ENCRYPTED, 422)


async def test_owner_password_only_pdf_is_read() -> None:
    w = PdfWriter(clone_from=io.BytesIO(text_pdf("Day 1 Lisbon")))
    w.encrypt("", owner_password="owner")  # noqa: S106
    out = io.BytesIO()
    w.write(out)
    assert "Day 1 Lisbon" in await file_to_text("a.pdf", out.getvalue())


async def test_pdf_without_text_is_refused() -> None:
    assert await code_of("a.pdf", blank_pdf()) == (file_text.PDF_NO_TEXT, 422)


async def test_pdf_over_the_page_cap_is_refused() -> None:
    data = blank_pdf(file_text.MAX_PDF_PAGES + 1)
    assert await code_of("a.pdf", data) == (file_text.PDF_TOO_MANY_PAGES, 422)


async def test_pdf_text_over_the_character_cap_is_413(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(file_text, "MAX_EXTRACTED_CHARS", 10)
    assert await code_of("a.pdf", text_pdf("Day 1 Lisbon and Sintra")) == (
        file_text.TEXT_TOO_LONG,
        413,
    )


def test_clean_label_drops_control_characters_and_caps_length() -> None:
    assert file_text.clean_label("a\x00b\n.txt") == "ab.txt"
    assert file_text.clean_label(None) == ""
    assert len(file_text.clean_label("x" * 500)) == 200
