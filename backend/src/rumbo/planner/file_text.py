"""Turns an uploaded plan file (.txt, .md, PDF) into plain text for the import pipeline.

The bytes are untrusted: the size, page count and text length are capped, the PDF magic is
checked, and every pypdf failure (encrypted, malformed, text-less scan) becomes a `FileTextError`
with a stable code. No OCR. The text goes on to `importer.check_import_text` and the LLM as
untrusted data."""

import asyncio
import io
import logging

from pypdf import PdfReader

from rumbo.planner.importer import IMPORT_TEXT_TOO_LONG, MAX_IMPORT_TEXT_CHARS

logger = logging.getLogger(__name__)

MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_PDF_PAGES = 40
MAX_EXTRACTED_CHARS = MAX_IMPORT_TEXT_CHARS

UNSUPPORTED_FILE_TYPE = "import_file_unsupported"
FILE_TOO_LARGE = "import_file_too_large"
PDF_ENCRYPTED = "import_pdf_encrypted"
PDF_INVALID = "import_pdf_invalid"
PDF_NO_TEXT = "import_pdf_no_text"
PDF_TOO_MANY_PAGES = "import_pdf_too_many_pages"
TEXT_TOO_LONG = IMPORT_TEXT_TOO_LONG

_TEXT_EXTENSIONS = (".txt", ".md", ".markdown")


class FileTextError(ValueError):
    """The file cannot be turned into text; `code` is the stable error code, `status` the HTTP
    status the endpoint answers with."""

    def __init__(self, code: str, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.code = code
        self.status = status


def file_kind(file_name: str | None) -> str:
    """'pdf' or 'text'; FileTextError (415) for anything else (images, .docx, ...). The PDF is
    recognised by its extension, then its `%PDF-` magic is required."""
    name = (file_name or "").lower()
    if name.endswith(".pdf"):
        return "pdf"
    if name.endswith(_TEXT_EXTENSIONS):
        return "text"
    raise FileTextError(UNSUPPORTED_FILE_TYPE, "Only .txt, .md and PDF files can be imported.", 415)


def decode_text(data: bytes) -> str:
    """UTF-8 text: a BOM is dropped, invalid bytes become U+FFFD."""
    return data.decode("utf-8-sig", errors="replace")


def _extract_pdf(data: bytes) -> str:
    # pypdf raises many exception types on hostile input; all of them mean "unreadable".
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted and not reader.decrypt(""):
            # an owner-password-only PDF opens with the empty user password
            raise FileTextError(PDF_ENCRYPTED, "This PDF is password protected.")
        count = len(reader.pages)
        if count > MAX_PDF_PAGES:
            raise FileTextError(PDF_TOO_MANY_PAGES, f"The PDF has more than {MAX_PDF_PAGES} pages.")
        parts: list[str] = []
        total = 0
        for page in reader.pages:
            parts.append(page.extract_text() or "")
            total += len(parts[-1])
            if total > MAX_EXTRACTED_CHARS * 2:
                break  # far over the cap already: no need to read the rest
        return "\n\n".join(parts)
    except FileTextError:
        raise
    except Exception as exc:
        logger.info("pdf import unreadable: %s", type(exc).__name__)
        raise FileTextError(PDF_INVALID, "This PDF could not be read.") from None


async def file_to_text(file_name: str | None, data: bytes) -> str:
    """The text of an uploaded file, stripped and within the caps; FileTextError otherwise.
    pypdf runs in a worker thread."""
    if len(data) > MAX_FILE_BYTES:
        raise FileTextError(FILE_TOO_LARGE, "The file is too large.", 413)
    kind = file_kind(file_name)
    if kind == "pdf":
        if not data.startswith(b"%PDF-"):
            raise FileTextError(PDF_INVALID, "This is not a PDF file.")
        text = (await asyncio.to_thread(_extract_pdf, data)).strip()
        if not text:
            raise FileTextError(
                PDF_NO_TEXT, "This PDF has no text (a scan?). Paste the text instead."
            )
    else:
        text = decode_text(data).strip()
        if not text:
            raise FileTextError("import_text_empty", "The file has no text.")
    if len(text) > MAX_EXTRACTED_CHARS:
        raise FileTextError(
            TEXT_TOO_LONG, f"The text is longer than {MAX_EXTRACTED_CHARS} characters.", 413
        )
    return text


def clean_label(file_name: str | None) -> str:
    """A file name safe to store: control characters (NUL included) removed, length capped."""
    return "".join(c for c in (file_name or "") if c.isprintable())[:200]
