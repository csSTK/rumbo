---
name: next-task-findings
description: Writes problems found outside the scope of the current task into the shared backlog as beads labelled `finding`, deduplicated and grouped under a few standing findings epics so each epic can be run with /next-task. Used by the /next-task orchestrators after each child and before finishing; also usable on its own.
---

# next-task-findings

The shared backlog for findings is **beads with the label `finding`** (synced via Dolt, so every session and machine sees them). Not a markdown file: findings are tracked in beads like all other work.

Findings are not loose beads. Each one is a **child of a category epic**, with a `model:` label and acceptance criteria, so `/next-task <findings-epic>` can run the whole group without further planning.

**Input:** the findings to record, each with a file/line, what is wrong and why it matters, and the bead it was discovered in (`<source-id>`). Sources:
- the "Findings" section of an implementer report
- the reviewer's "Out-of-scope" list
- your own review of the child's diff (`git diff` in the worktree) during verification

## What counts

- Something wrong or worth improving that is **outside the current bead's acceptance criteria**. A defect in the bead's own scope is not a finding: send it back to the implementer.
- Concrete and verifiable: a file, a scenario, a reason. No vague "could be cleaner".
- **Not filed:** priority 4 (nice to have), nits and style preferences. List them in the run report under **Notes, not filed**, one line each (`file:line` and what), so the backlog holds only work someone would run.
- There is no per-run limit otherwise. The grouping into epics keeps the backlog workable.

## Categories

Two classes, four category epics. Pick exactly one category per finding.

| Class | Category epic title | Slug | Typical content |
|---|---|---|---|
| Real | Security & authorization | `security` | auth, permission, token, egress, path, subprocess, secret handling, missing re-authorization |
| Real | Bugs & correctness | `bugs` | wrong behaviour, data loss, races, broken UX flows |
| Quality | Tests & CI stability | `tests` | flaky tests, missing malicious-case or edge tests, CI gaps |
| Quality | Code quality, UI & docs | `quality` | duplication, dead code, naming, design-system gaps, stale docs |

**Category epics are standing and never closed**, even when all children are done (no `bd close`, no `bd epic close-eligible` on them). One open epic per category.

Class "Real" = a bug, security issue, data-loss risk or CLAUDE.md rule violation. Everything else is "Quality". Quality items are never priority 1 or 2.

## Steps

1. **Deduplicate:** `bd search "<key words>"`, `bd search "<file path>"` and `bd list --label finding --status open`. If an open bead already covers it, add a note instead: `bd update <id> --append-notes "Seen again in <source-id>: <one line>"` (always `--append-notes`: `--notes` replaces what is there). For a failing or flaky test, also search **closed** beads for the test's name (`bd list --label finding --status closed`): if one matches, the earlier fix didn't hold, so file a new finding that says "regressed, see <closed id>", with the priority raised by one.
2. **Find or create the category epic.** `bd list --type epic --status open --label fcat:<slug>`. Always use that one, even while it is being run: never create a second epic for the same category. If there is none at all, create it:

   ```bash
   bd create --type=epic --priority=<2 for Real categories, 3 for Quality> \
     --title="<epic title from the table>" --labels fcat:<slug> \
     --description="Standing backlog of <category> findings. Run with /next-task <id>." \
     --acceptance="All child findings closed or consciously dropped."
   ```
3. **File the finding, then move it under the epic.** Two commands, never `bd create --parent`: that numbers the bead `<epic>.<n>` per clone, so two runs working at the same time give the same ID to different findings.

   ```bash
   ID=$(bd create --silent --title="<short claim>" --type=<bug|chore> --priority=<1-3> \
     --labels finding,model:<haiku|sonnet> \
     --deps discovered-from:<source-id> \
     --description="<file:line>. <what happens, concrete scenario>. <why it matters>." \
     --acceptance="<testable: how we know it's fixed, including the test that proves it>") \
     && bd update "$ID" --parent <epic-id> && echo "$ID"
   ```

   - `bug` for wrong behaviour, `chore` for quality. Priority: 1 security or data loss, 2 user-visible bug, 3 quality (4 is not filed, see above).
   - `model:` by the Model Policy in CLAUDE.md. When unsure, `sonnet`:
     - `haiku`: Small, well-specified, low-risk changes: boilerplate, simple entities/DTOs, renames, config tweaks, docs, straightforward tests. Never for auth, sessions, sharing or permissions, crypto, AI keys, LLM calls, inbound email, offline sync or geo/routing logic.
     - `sonnet`: Everything else: multi-file features, non-trivial logic, debugging, refactors, streaming, and always auth, sessions, sharing or permissions, crypto, AI keys, LLM calls and prompt handling, inbound email parsing, offline sync and geo/routing logic. When unsure, use sonnet.
   - The description and criteria must be enough to run without a planning session. If a finding needs a design decision (an open question), don't file a runnable child: say so in the description and leave out the `model:` label so `next-task-plan` stops on it.
4. **Share them at once:** after filing a batch, `node .claude/scripts/beads-sync.mjs push` from the main checkout (it merges what other clones pushed first). If it fails, report it and go on, never force. Other clones then see these findings and don't file them again.
5. **Don't fix it here** and don't widen the running task. Findings never block the run, except priority 1: report those to the user at once (in the report; mid-run, never ask).

## Report

One line per finding: bead ID (or the existing one it was added to), epic, priority, title.
