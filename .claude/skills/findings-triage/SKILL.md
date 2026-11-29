---
name: findings-triage
description: Clean up the findings backlog. Read-only checker sub-agents go through the open `finding` beads under the standing findings epics and check each against origin/dev: still valid, already fixed (by which commit), stale, duplicate, wrong category or priority, or not runnable as written. You show one proposal table and apply only what the user approves. Use when the user asks to triage, clean up, prune or prioritize the findings, or types /findings-triage.
---

# findings-triage

`next-task-findings` files every out-of-scope problem it sees, with no per-run limit, so the standing findings epics only grow. This skill keeps them worth running: it closes what is fixed or obsolete, merges duplicates and fixes priorities and categories. This is planning work: per the Model Policy in CLAUDE.md it belongs on the `opus` model. If the session isn't on `opus`, say so and suggest `/model opus` before continuing. Never fix code here.

**Input** (`$ARGUMENTS`): category slugs or findings epic IDs to limit the triage to; default all categories.

## 1. Collect

- `bd dolt pull` (stop on a failure or conflict) and `git fetch origin dev`.
- The category epics: `bd list --type epic --status open --label fcat:<slug>` per category (four, see `next-task-findings`). Their open children: `bd list --parent <epic> --status open`. Skip children that are `in_progress` (a run is working on them).
- Nothing open: say so and stop.

## 2. Check (sub-agents)

Split the open findings into groups of at most 15, one group per category epic (split a larger epic). Start one checker per group **in one message** (parallel), each with `subagent_type: "general-purpose"` and `model: "sonnet"`:

```
You check findings (beads with the label `finding`) against the current code on origin/dev in <repository root>. Read-only: no Edit/Write, no `bd` writes, no git changes (reading with `git show origin/dev:<path>`, `git log origin/dev`, `git grep <pattern> origin/dev` is fine), no test runs.
Findings: <IDs of the group>. Also open, for duplicate checks: <ID: title of every other open finding and open bug>.
For each finding: `bd show <id>`, then look at the file and line it names on origin/dev.
Verdict per finding, exactly one:
- VALID: the problem is still there as described
- FIXED: the code no longer has the problem; name the commit (`git log -S` or `git log -L` on origin/dev)
- STALE: the file, function or feature it names is gone or changed so the finding no longer applies
- DUPLICATE <id>: another open bead covers the same problem
- RECATEGORIZE <slug>: valid, but belongs to another category
- REPRIORITIZE <0-4>: valid, but the priority is wrong by the rules in .claude/skills/next-task-findings/SKILL.md
- NOT RUNNABLE: valid, but the description or acceptance criteria are too vague to implement, or the `model:` label is missing without an open decision named
Report one line per finding, nothing else: `<id> | <verdict> | <evidence: file:line, commit sha or the other bead id> | <one-line reason>`
```

## 3. Propose

Merge the checkers' lines into one table, grouped by verdict (VALID rows only counted, not listed). Check every non-VALID row yourself before you propose it: read its evidence (the commit, the line, the other bead). Drop rows whose evidence doesn't hold.

Rules:
- **Security findings and priority 0–1 findings are never closed as STALE**, only as FIXED with a commit you checked.
- A DUPLICATE keeps the bead with the better description and criteria; the other is closed and its useful notes are copied over.
- Quality findings are never priority 1 or 2 (`next-task-findings`).
- NOT RUNNABLE: propose the missing description or criteria text when the evidence makes it clear; otherwise propose leaving it for the user to clarify.

Show the table, then ask with AskUserQuestion: "Apply all" (first), "Apply some" (then ask which, multiSelect, by verdict or ID), "Apply none".

## 4. Apply

Only the approved rows:

- FIXED, STALE: `bd close <id> --reason "<Fixed in <sha> | Stale: <reason>> (findings-triage)"`
- DUPLICATE: `bd update <kept> --append-notes "<copied notes>"` if any, then `bd close <id> --reason "Duplicate of <kept> (findings-triage)"`
- RECATEGORIZE: `bd update <id> --parent <the other category's epic>`
- REPRIORITIZE: `bd update <id> --priority <n>`
- NOT RUNNABLE with a proposed fix: `bd update <id> --description "<...>"`, `--acceptance "<...>"` and the label `bd update <id> --add-label model:<haiku|sonnet>`

Never close a category epic, even when it ends up empty (`next-task-findings`). Then `bd dolt push` (on a rejection: `bd dolt pull`, then push again; report if it still fails). Don't commit.

## Report

Keep it short: per category the open count before and after, the beads closed (ID, reason), merged, moved and reprioritized, and the findings left for the user to clarify. Name the category epic to run next with `/next-task <epic-id>` (the one with the most priority-1 and -2 findings).
