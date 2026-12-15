---
name: next-task-beads
description: Implement one or more individual beads (tasks, bugs, chores, findings — not epics) end to end, like /next-task but without an epic. Creates a worktree branch, plans waves, hands each bead to an implementer sub-agent, records findings, closes the beads, pushes to dev. Use when the user says "next-task-beads <id> [<id> ...]" or asks to implement specific beads.
---

# next-task-beads

Same pipeline as `next-task`, for a hand-picked set of beads instead of an epic's children. **Model check first:** before any other step or tool call, check the session model. If it isn't Opus (Model Policy in CLAUDE.md), stop, say so and suggest `/model opus`. Don't create branches or claim beads first.

**Input:** one or more bead IDs, optionally with the flags `--no-watch-ci` and `--unattended` (`$ARGUMENTS`; `--watch-ci` is accepted and changes nothing; the whole-branch review before the push always runs, against the beads' descriptions and criteria). If none is given, stop and ask; never pick beads yourself. If an ID is an epic, stop and point to `/next-task` (or `/next-task-batch` for several epics).

**By invoking this skill the user authorizes** for these beads: creating and deleting one branch and worktree, committing, pushing it to `dev` (fast-forward only), pushing the run's own branch to origin as a backup and deleting it there after the push (with `--force-with-lease`, on that branch only) and filing `finding` beads. Nothing else: never force-push dev or any other branch, never rewrite pushed history of dev, never add attribution lines.

## Steps

Follow `next-task` steps 1–8, including its **Run lock**, **Run state**, **Questions don't stop the run** and **Unattended** rules, with these differences:

Record: the `run-start` uses `--kind beads --units <bead ids>`.
1. **Branch:** `next-task-branch` with prefix `task`, unit ID = the first bead ID, title = that bead's title (one bead) or a short summary of the set. E.g. `task/rumbo-hae-event-worker-interrupt`. Then `RS start <unit> --kind beads --units <bead ids> --branch <branch> --worktree <WT> --base origin/dev`.
2. **Check beads:** `next-task-plan` part 1 with the given beads as the work set. Beads without a `model:` label fail the check: stop and suggest `/text-to-task` or adding the label. (Findings filed by `next-task-findings` already carry one. To run a whole group of them, use `/next-task <findings-epic>`.) Dependencies between the given beads order the waves; an open blocker outside the set stops the run.
3. **Dependencies, plan, hand-off, verify, findings:** exactly as in `next-task` steps 3–6, including the **Red before green** check (a report without it is a must-fix) and the **Red-green check** script run (`.claude/scripts/red-green-check.sh <WT> --files <the bead's file set>` after re-running `next-task-test`, before the review; its output goes to the reviewer), the run-state records (`RS child`) and the `next-task-review` loop after each bead (max 3 rounds, then the bead is blocked) and the BLOCKED handling (blocked bead: status `blocked`, notes, dependents skipped). Commit each bead as `<bead title> (<bead-id>)`.
4. **Finish:** as `next-task` step 7: nothing committed stops with the worktree kept; some beads blocked and some committed is a **partial landing** (save the blocked beads' work with `RS save-wip --clean`, land the committed ones); else `next-task-finish` as a bead run (no epic to close; docs commit `Document <short summary> (<ids>)`, naming only the committed beads).
5. **Watch CI:** as `next-task` step 8 (watched unless `--no-watch-ci`).

## Report

As in `next-task`: each bead with its commit hash, test results, findings filed and notes not filed, blocked beads with their reasons and saved work, open questions, push result, CI result. If stopped early: which step, why, branch and worktree state. End with the **Safe to exit** block of `next-task`.
