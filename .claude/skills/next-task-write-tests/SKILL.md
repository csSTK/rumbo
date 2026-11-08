---
name: next-task-write-tests
description: Write failing tests from a beads task's acceptance criteria before implementing (test-first). Backend pytest / Testcontainers, frontend Vitest / Testing Library. Used by implementer sub-agents in /next-task; also usable on its own for any bead.
---

# next-task-write-tests

Turn every acceptance criterion of the bead into at least one test that **fails now**. Don't write production code in this step. The only exception is the minimum stub needed to compile, such as an empty method or class.

**Backend** (`backend/tests/<feature>/`):
- pytest. One module per module under test: `test_<module>.py`. API tests use `httpx.AsyncClient` against the FastAPI app.
- Anything touching the database uses the PostGIS Testcontainers fixture from `tests/conftest.py`. Don't start ad-hoc containers.
- Mock only at module boundaries, such as the adapters in `integrations/` (routing, LLM, email). Don't mock the code under test or SQLAlchemy.
- Security-relevant code always gets tests for the malicious cases:
  - access to another user's trips, bookings or documents
  - untrusted input: inbound emails and LLM output are validated against a schema, never trusted
  - missing or invalid session

**Frontend** (`frontend/src/...`, test file next to the code as `<name>.test.ts(x)`):
- Vitest with Testing Library. Test behavior as a user sees it: roles, labels, text. Don't test implementation details.
- Mock the network at the `apiFetch` boundary. Don't mock React Query.

**Naming:** test names state the behavior, e.g. `test_rejects_access_to_foreign_trip` or `shows error when start fails`.

**Done when:**
- every acceptance criterion maps to at least one test
- the new tests compile
- running them (`next-task-test`) shows them **failing for the expected reason**: an assertion or a missing behavior, not a typo or a setup error

**Red before green:** capture that failing run before coding: per new/changed test the test name and the failing assertion line (or error message). Only exception: pure refactor, docs-only or config-only beads, where the report states the exception and why no test can fail first. No silent skipping.

List the criterion → test mapping and the red evidence in your report.
