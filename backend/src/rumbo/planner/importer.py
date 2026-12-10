"""Import an itinerary from untrusted text (a blog post, a note) into a reviewable proposal.

The draft pipeline with a different first step: one LLM call reads the text (`LlmImport`, invalid
output is retried once), then the draft resolver geocodes every stay, stop and lodging (flags
`unresolved` and `check_place` exactly like a draft) and the feasibility checks run. The result
is a `DraftProposal` stored on the run, so the draft review and apply work unchanged. There is no
repair round: the proposal says what the text says. Nothing is written to the trip until apply.
"""

import dataclasses
import logging

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service as ai_service
from rumbo.planner import runs
from rumbo.planner.draft import DraftJob, run_draft
from rumbo.planner.import_schemas import LlmImport
from rumbo.planner.prompts import IMPORT_SYSTEM_PROMPT, import_turn

logger = logging.getLogger(__name__)

MAX_IMPORT_TEXT_CHARS = 60_000
IMPORT_TEXT_TOO_LONG = "import_text_too_long"
IMPORT_TEXT_EMPTY = "import_text_empty"


class ImportTextError(ValueError):
    """The text cannot be imported; `code` is stored on the run (and usable by the endpoint)."""

    code = "import_text_invalid"


class ImportTextTooLong(ImportTextError):
    code = IMPORT_TEXT_TOO_LONG


class ImportTextEmpty(ImportTextError):
    code = IMPORT_TEXT_EMPTY


def check_import_text(text: str) -> str:
    """The stripped text, or ImportTextEmpty / ImportTextTooLong. Called before any LLM call."""
    text = text.strip()
    if not text:
        raise ImportTextEmpty("There is no text to import.")
    if len(text) > MAX_IMPORT_TEXT_CHARS:
        raise ImportTextTooLong(f"The text is longer than {MAX_IMPORT_TEXT_CHARS} characters.")
    return text


def import_job(job: DraftJob, text: str) -> DraftJob:
    """A draft job (trip snapshot, geocoder, router, lodging search, locale, reservation) turned
    into an import job for `text`."""
    text = check_import_text(text)
    return dataclasses.replace(
        job,
        feature="import",
        system=IMPORT_SYSTEM_PROMPT,
        schema=LlmImport,
        first_turn=import_turn(job.trip.for_prompt(), text),
        repair_rounds=0,
    )


async def _fail_before_start(db: AsyncSession, job: DraftJob, message: str, code: str) -> None:
    try:
        if job.reservation is not None:
            await ai_service.release_usage(db, job.reservation)
        await runs.set_failed(db, job.run_id, message, code)
    except Exception as inner:
        logger.error("import run %s could not be failed: %s", job.run_id, type(inner).__name__)


async def run_import(db: AsyncSession, job: DraftJob, text: str) -> None:
    """Runs the import for a `running` planner run and finishes it: `proposed`, or `failed` with
    a safe message and an error code. Text that is empty or too long fails the run before any
    LLM call, and so does an unexpected error while building the prompt (the reservation is
    released). Never raises."""
    try:
        ready = import_job(job, text)
    except ImportTextError as exc:
        await _fail_before_start(db, job, str(exc), exc.code)
        return
    except Exception as exc:
        logger.error("import run %s could not start: %s", job.run_id, type(exc).__name__)
        await _fail_before_start(
            db, job, "The import failed unexpectedly. Try again.", "unexpected"
        )
        return
    await run_draft(db, ready)
