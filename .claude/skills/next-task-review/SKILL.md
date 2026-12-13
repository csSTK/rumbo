---
name: next-task-review
description: Review step after each child bead in /next-task, /next-task-beads and /next-task-batch. Fresh read-only reviewer sub-agents (never the implementer), one per applicable review lens (code always; security, UI, UX and others when they apply), run in parallel, review the child's diff against the bead's acceptance criteria and the CLAUDE.md rules, and return must-fix (impl or spec) vs out-of-scope findings, merged into one list. Normally invoked by those skills, not directly.
---

# next-task-review

Independent review of one child's work before it is committed. Each reviewer is a **fresh** implementer agent, never the one that implemented the child. It only reads and reports.

## Lenses

A review is split into **lenses**: each lens is one reviewer with one checklist, so no checklist gets lost in a long one. Pick the lenses that apply, then start their reviewers **in parallel** (one message, several Agent calls).

| Lens | Runs for | Runs when | Reviewer | Checks |
|---|---|---|---|---|
| `code` | each bead and branch review | always | `implementer-sonnet` | the checklist under "Code lens" below |
| `security` | each bead | the diff touches auth, sessions, sharing or permissions, crypto, AI keys, LLM calls or prompt handling, inbound email parsing, outbound requests (SSRF), uploads or stored attachments | `implementer-sonnet` | authorization on every new entry point and per-trip role checks; input validation and injection (SQL, command, path traversal, prompt injection into LLM calls); SSRF-safe outbound requests; secrets in code, logs or tests; token, session and crypto handling; malicious-case tests exist for the security-relevant code (see next-task-write-tests) |
| `ui` | each bead | changed files under `frontend/` | `implementer-sonnet` | follows the apple-design skill (read .claude/skills/apple-design/SKILL.md): design tokens instead of literal values, spacing and typography, loading, empty, error and disabled states, both themes, accessibility (roles, labels, focus order, contrast), en and de strings |
| `ux` | branch review | changed files under `frontend/` | `implementer-sonnet` | the user flows the work set adds work end to end across its beads, online and offline: each new screen or action is reachable, navigation and wording are consistent, error and empty paths lead somewhere, no dead ends, and the e2e specs cover the main journey |

- **Runs for:** per-bead lenses run in the review after each child; branch lenses run in the branch review of `next-task-finish`.
- **Runs when:** a path condition applies when a changed file of the diff starts with one of the prefixes, or matches one of the patterns: `<folder>/**/*.<ext>` is any file with that extension below that folder, at any depth, and `**/*.<ext>` any file with it anywhere. A text condition is your judgement on the diff; when in doubt, run the lens. "always" lenses always run.
- Name the lenses you start and the ones you skipped (one line, with the reason) in the run report.

## Input

- bead ID, worktree path `<WT>`, branch name
- the output of `.claude/scripts/red-green-check.sh <WT>` (run by the orchestrator; for the branch review: `... <WT> origin/dev`)
- diff range: the child's uncommitted changes (`git diff HEAD` plus untracked files from `git status --short`) in `<WT>`; if already committed, `<base>..HEAD`

## Reviewer prompt

Give each reviewer a prompt that starts with the line `Role: review-<lens>`, then: the input above, its lens name and checklist (from the table; for the code lens the list under "Code lens"), and these instructions.

0. Check `<WT>` and branch as in `next-task-implement` step 0. Start every Bash command with `cd <WT> &&`.
1. `bd show <id>` for the acceptance criteria. **Don't** claim or update the bead.
2. Read the diff first, with context: `git diff -U10 HEAD` (or `git diff -U10 <range>`). Read untracked files in full. Read more of a changed file only where the diff isn't enough to judge (callers of a changed function, the surrounding class, a test's fixtures), with line ranges or grep, not the whole file. Read the whole file when it is small or the change rewrites most of it. Read whatever your lens's checklist needs. Check only your lens; leave the other lenses' topics to their reviewers.
3. **Read-only:** no Edit/Write, no commits, no `git add`/`stash`/`checkout`, no `bd` writes, no test or build runs that change files. Re-checking with read-only commands is fine.

### Code lens

- every acceptance criterion is met and covered by a meaningful test
- would it pass on the old code: use the red-green script output (you can't run it read-only). Every `GREEN-ON-OLD` test is must-fix unless the bead is a stated exception (pure refactor/docs/config) or the implementer's report justifies it as a deliberate regression guard. `RED-COMPILE` is accepted. Exit code 2 or no output: ask the orchestrator for a rerun. The `UNCHANGED` count is untouched tests, ignore it. E2E specs run only where the area has a Playwright config; a `SKIP ... e2e` line or no line means: judge those specs from the diff (e.g. asserting only on mocks with no real outcome).
- CLAUDE.md Working Rules, Security, Architecture and Testing rules (the UI lens covers the `apple-design` skill in depth)
- Code Map entries in `docs/CODE_MAP.md` match the added, moved or removed files
- no scope creep, no secrets in code, logs or tests

## Output

At most ~150 words plus one line per finding. No summary of the diff, no praise, no restating the checklist.

```
Lens: <name>
Worktree: <path> / <branch>
Verdict: PASS | FIX
Must-fix:
- [impl|spec] <file:line> <what is wrong> / <why> / <expected fix>
Out-of-scope:
- <file:line> <what> / <why>
```

- **Must-fix** = a problem **within the child's scope** that blocks the commit: a criterion not met, a rule violation, a bug, a missing or meaningless test (including one that would also pass on the pre-change code). Be concrete; no style nitpicks. Each one is typed:
  - `impl`: the code or tests are wrong; the implementer can fix it within the bead as written.
  - `spec`: the bead itself is the problem: an acceptance criterion is wrong, missing, contradicts CLAUDE.md or another criterion, or needs a decision nobody made. The implementer can't fix that without guessing.
- **Out-of-scope** = problems outside the child's scope. The orchestrator records them via `next-task-findings`.
- `Verdict: PASS` only when Must-fix is empty. "None" for empty lists.
- Nits, style preferences and "could also" suggestions are neither must-fix nor out-of-scope findings: leave them out.

## Merge (the orchestrator's side)

When all reviewers of a round are back, merge their outputs into **one** list before acting: drop duplicates (same file:line and problem, keep the most concrete wording), keep each item's type and lens. The round's verdict is FIX if any lens says FIX. Keep only the merged list in your notes, not the raw reviewer outputs.

## Branch review (always)

Run by `next-task-finish` before the push, once per run. The code lens plus every branch lens that applies, in parallel, with the whole branch as input: diff `origin/dev..HEAD` in `<WT>`, checked against the epic's (or all given beads') description and acceptance criteria as a whole. In a partial landing, only the committed children's criteria count: tell the reviewers which children are blocked or skipped, so their missing work is not a finding. The code lens looks for gaps between children, inconsistent behaviour, missing wiring or `docs/CODE_MAP.md` lines. Same checklists (including the red-green script output), same output format and the same merge. This is the biggest diff: read it as in step 2 (`git diff -U10 origin/dev..HEAD`), with targeted reads only where it isn't enough. One fix round only, no 3-round loop (see `next-task-finish`).

## Loop (the orchestrator's side)

1. After the implementer reports and you verified its result, start the applicable lenses' reviewers and merge their outputs.
2. Out-of-scope items: `next-task-findings`.
3. **`spec` must-fix items** go back to planning, not to the implementer: park that child uncommitted with its question (`next-task`, **Questions don't stop the run**): `bd update <child> --status blocked --append-notes "spec: <each spec item>"` and `RS child <unit> <child> --status blocked --question "<what needs deciding>"`, then treat it like a BLOCKED child (`next-task` step 6: dependents skipped, independent children continue, the committed ones land). The report tells the user to fix the bead (`/text-to-task` or `bd update`) and rerun the same command. `impl` items found in the same round go into the notes too.
4. **`impl` must-fix items** (and no `spec` item): send the merged list to the **same implementer** (SendMessage; if it can't be reached, start a new implementer with the findings), then re-verify and review again. The next round runs the code lens and every lens that said FIX.
5. **Max 3 review rounds** per child. If the third review still has must-fix items, the child is blocked: don't commit it, handle it like a BLOCKED child (`next-task` step 6) with the open findings as its reason, and report them.
6. Commit the child only after a PASS of every lens of the round. A round in which every lens says PASS **ends** the review: commit right away. Never start another round for nits, should-fix items, consistency touch-ups or your own second thoughts; a real defect outside the must-fix list goes to `next-task-findings`, nothing else does.

Record: `review --bead <id> --verdict <PASS|FIX> --mustFix <n> --round <n> --lenses <name,name>` once per round after the merge (merged verdict and must-fix count; branch review: `--bead branch`, with `step-start/step-end --step review` around it).
