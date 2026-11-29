---
name: bug-to-task
description: Turn a bug report into a runnable beads bug with a failing reproduction test. Checks the report is specific enough (asks the user if not), looks for duplicates and the bead that caused a regression, has a sub-agent write the smallest test that fails on origin/dev for the reported reason in a throwaway worktree, and files one bug bead that carries the test, so /next-task-beads starts from a proven red test. Use when the user reports a bug, says something is broken or wrong, or types /bug-to-task.
---

# bug-to-task

Turn the user's bug report into one `bug` bead that carries a **reproduction test that already fails**. The implementer later starts from that test, so red before green is proven before any planning. This is planning work: per the Model Policy in CLAUDE.md it belongs on the `opus` model. If the session isn't on `opus`, say so and suggest `/model opus` before continuing. Never fix the bug here.

Input: the text after the command (`$ARGUMENTS`), or the user's latest message if that's empty. A feature request is not a bug: point to `/text-to-task` and stop.

## 1. Gather context (cheap, targeted)

- Read CLAUDE.md: the working rules, model policy, architecture, security and testing sections. Grep `docs/CODE_MAP.md` for the affected paths; only open code if the map isn't enough.
- `bd dolt pull` (stop and report on a failure or conflict), then look for duplicates: `bd search "<key words>"`, `bd list --type bug --status open` and `bd list --label finding --status open`. An open bead that already covers it: add a note (`bd update <id> --append-notes "Reported again: <one line>"`), report the ID and stop.
- **Regression?** `bd list --status closed` and `bd search "<key words>"` for a closed bead that built or fixed this behaviour, and `git log --oneline -20 -- <affected paths>` for recent changes there. Note the bead ID or commit if one clearly caused it.

## 2. Scope check

The report is specific enough only if you can answer all of these without guessing:

1. **Actual:** what happens, with the exact error, output or wrong value where there is one?
2. **Expected:** what should happen instead, and does CLAUDE.md or the code confirm that is the intended behaviour?
3. **Trigger:** which input, steps or state cause it? Always, or only sometimes?
4. **Placement:** which area (backend|frontend) and module?

If any answer is missing, ask with AskUserQuestion: at most 4 specific questions, concrete options, your recommendation first. Never ask what CLAUDE.md or the code already answers. If "expected" depends on an open decision, say so: file the bug without a `model:` label (so `next-task-plan` stops on it) and skip step 3.

## 3. Reproduce

**Worktree.** Find the main repo once: `dirname "$(git rev-parse --path-format=absolute --git-common-dir)"` is `<MAIN>`; the worktree `<WT>` is `<MAIN>`'s parent directory plus `/<MAIN's directory name>-repro-<slug>` (`<slug>` = 2–4 lowercase words of the bug, joined by hyphens). Shell variables don't survive between Bash calls, so write both as **literal paths** in every command. `git -C <MAIN> fetch origin dev`, then `git -C <MAIN> worktree add --detach <WT> origin/dev`. Nothing in `<WT>` is ever committed or pushed.

**Reproducer.** Start one sub-agent with `subagent_type: "general-purpose"` and `model: "sonnet"`:

```
Write a reproduction test for a bug in worktree <WT> (detached at origin/dev). Start every Bash command with `cd <WT> &&` and use absolute paths under <WT>; never commit, push, switch branches or touch the main checkout.
Bug: <actual vs expected, trigger, area and module from the scope check>
1. Install the area's dependencies exactly as the lockfile says (frozen/locked mode, no updates).
2. Write the smallest test that shows the bug, in the area's existing test framework and in the test file where the fix's test belongs (follow CLAUDE.md and neighbouring tests). Assert the expected behaviour, so the test fails now and passes once the bug is fixed. No production code changes, no mocks of the unit under test.
3. Run only that test, as .claude/skills/next-task-test/SKILL.md says under "Running a command". It must fail on an assertion that matches the reported symptom, not on a compile, import or setup error. At most 3 attempts.
Report, nothing else:
REPRO: REPRODUCED | NOT REPRODUCED
File: <path relative to the repo root> (new file or existing file)
Test: <test name>
Code: <the full test, or for an existing file only the added lines and where they go>
Failure: <the failing assertion line and up to 10 output lines>
Notes: <for NOT REPRODUCED: what you tried and what happened instead>
```

Check the report: the failure must match the reported symptom. If it fails for another reason, send the reproducer that reason once (SendMessage).

- **REPRODUCED** and the test is at most about 60 lines: go on.
- **NOT REPRODUCED**, or the test is much larger: ask the user (AskUserQuestion): "File without a reproduction" (the bead says what was tried) or "Stop". If they add details instead, run the reproducer again with them.

**Clean up** in every case before step 4: `cd <WT> && git status --short`, delete the files the reproducer added and `git -C <WT> checkout -- <files>` the ones it changed (this worktree is yours and throwaway), then `git -C <MAIN> worktree remove <WT>` (never `--force`). If the removal fails, report the path and what is left in it.

## 4. Create

One `bug` bead, no epic. Only if the fix clearly spans more than one area or needs a schema change first, create an epic with children as `text-to-task` step 4 describes and put the reproduction into the child that fixes the behaviour.

```bash
BUG=$(bd create "<imperative title: Fix <symptom> when <trigger>>" -t bug -p <priority> -l model:<haiku|sonnet> --silent \
  -d "<actual vs expected, trigger, files to touch>
Regression of <bead or commit>, if found in step 1.

Reproduction test (fails on origin/dev <short sha>): add to <file>
<test code in a fenced block>
Fails with: <assertion line>" \
  --acceptance "- The reproduction test from the description is added at <file> unchanged (or only adapted to the code it tests) and passes
- <the fixed behaviour, as the user sees it>
- <any further case the fix must cover, each with its test>")
```

- Priority: 1 for security, data loss or a broken main flow; 2 for other user-visible bugs; 3 for minor ones. Tell the user at once about a priority 1.
- `model:` by the Model Policy in CLAUDE.md; when unsure `sonnet`:
  - `haiku`: Small, well-specified, low-risk changes: boilerplate, simple entities/DTOs, renames, config tweaks, docs, straightforward tests. Never for auth, sessions, sharing or permissions, crypto, AI keys, LLM calls, inbound email, offline sync or geo/routing logic.
  - `sonnet`: Everything else: multi-file features, non-trivial logic, debugging, refactors, streaming, and always auth, sessions, sharing or permissions, crypto, AI keys, LLM calls and prompt handling, inbound email parsing, offline sync and geo/routing logic. When unsure, use sonnet.
- Without a reproduction: the description says "Not reproduced" with what was tried, and the first acceptance criterion is "a test that reproduces the bug fails before the fix and passes after it".

Then `bd dolt push` (on a rejection: `bd dolt pull`, then push again; report if it still fails). Do not commit.

## Report

Keep it short: the bead ID, title and priority, REPRODUCED or not (test name and failing line), the regression source if found, and the next step: `/next-task-beads <id>`.
