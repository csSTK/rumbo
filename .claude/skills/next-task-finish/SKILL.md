---
name: next-task-finish
description: Final step of /next-task and /next-task-beads once all sub-agents are finished. Rebases onto origin/dev, reviews the whole branch, runs the full test gate, records findings, writes short documentation, verifies the run state, pushes to dev from the worktree, then closes the landed beads, removes the worktree and branch and releases the run lock. Also lands the committed children of a run whose other children are blocked (partial landing). Normally invoked by those skills, not directly.
---

# next-task-finish

Only run this when every child of the run is committed, or, for a **partial landing**, when the blocked children's work was saved with `run-state.mjs save-wip --clean` (see `next-task` step 7) and the worktree holds only committed work. Worktree and branch are removed only after a successful push (step 9); any earlier stop keeps both for resuming.

Everything runs **inside the worktree** (`cd <WT> && ...`). The main checkout is never switched: the branch is pushed to `dev` directly, so other sessions keep their checkout. `RS` is `cd "$MAIN" && node .claude/scripts/run-state.mjs`, as in `next-task`; `RS step <unit> finish-<n>` at the start of each step below.

Docs happen **before** the push, so they're included in it. Beads close only **after** the push (step 8), once their code is on `dev`: a stopped or abandoned run never leaves a bead closed whose code didn't land. The `.beads/issues.jsonl` snapshot in the docs commit therefore still shows this run's beads in progress; the next run's export catches up.

**Partial landing:** the work set is only the **committed** children. The branch review checks them against their own criteria (the blocked and skipped children's criteria are not missing work), the docs commit names only them, only their beads close, and the epic stays open. Everything else is the same.

Every stop in this skill releases the run lock and runs `RS end` first (see `next-task`, **Run lock** and **Run state**); the worktree stays, so the rerun resumes the same run state. After a successful push the calling skill ends the run, after its CI step.

**Nothing to land** (`next-task-plan` found no open child, e.g. all had already landed): skip steps 1–7; step 8 closes the epic (bead runs: nothing to close), step 9 cleans up, and the run ends `already_done` (no CI step).

Record: `step-start --step finish` at the start. The branch review in step 2 records its `review` and `step-start/step-end --step review`, the full gate in step 3 its `tests` (see `next-task-test`). `step-start --step push` before step 7 and `step-end --step push --sha $(git rev-parse HEAD)` after it (the pushed commit), then, still in `<WT>` right before step 9 removes it, `step-end --step finish` and `run-end --status done` (record from `<WT>` while it exists, never after it is removed). Under `next-task-batch`, for the last epic that runs: also `run-end --run <BATCH-RUN> --status done|blocked` right before removing `<WT>`, or, if that epic stopped, from its kept `<WT>` at the stop (`blocked` if any epic stopped or was skipped). Every stop in this skill: `run-end --status blocked` (failed gate, conflict, rejected push, open must-fix, failed verify).

1. **Rebase onto the latest dev.** `git fetch origin` then `git rebase origin/dev`. If there are conflicts, stop and report. Don't resolve them by guessing. If the rebase moved the branch and a backup exists, update it as in `next-task` (**Backup after each wave**, with the lease).
2. **Branch review** (always, before the gate, so the gate runs once on the final code): run the branch mode of `next-task-review` over `origin/dev..HEAD` (code lens plus the branch lenses that apply), giving the reviewers the output of `.claude/scripts/red-green-check.sh <WT> origin/dev`.
   - PASS: continue. Out-of-scope items go to `next-task-findings` (step 4).
   - `impl` must-fix: one fix round by an implementer (SendMessage, or a new one whose prompt starts with `Role: fix`), verify it (`next-task-test` for its area) and commit as `Fix branch review findings of <unit-id>` (no bead ID in parentheses: `run-state.mjs verify` reads those as a child's commit), then review once more.
   - `spec` must-fix, or still must-fix after the fix round: **stop before the push**: no push, no bead closing, keep worktree and branch, report the open findings (`spec` items: which bead needs fixing, as open questions).
3. **Full test gate**, once, on the reviewed and fixed branch. Run `next-task-test full` **in a sub-agent** (`implementer-sonnet`; the gate's logs never enter your context). Its prompt starts with the line `Role: gate`, then: the worktree and branch, "run `.claude/skills/next-task-test/SKILL.md` with `full` and apply the flaky rule of `.claude/skills/next-task-finish/SKILL.md` step 3; change no files, commit nothing", and this report format: `Gate: PASS | FAIL | FLAKY`, the areas run and skipped, per area the passed/failed counts, and per failing test its name, whether the branch touches it or the code it tests, and up to 10 error lines.
   - **Flaky rule:** when tests fail, rerun **only the failing tests once** (the area's focused command narrowed to them). Still failing: `FAIL`. Passing on the rerun: `FLAKY`, but `FAIL` if the branch changed the test or the code it tests (a flake in your own code is a bug). Never a third run, never a rerun of the whole gate to "settle" it.
   - `PASS`: continue. `FAIL`: **stop**: don't close beads, don't push, and report the failure. `FLAKY`: file each flaky test with `next-task-findings` (category `tests`, the test's full name and both outputs in the description; dedupe against open **and closed** beads with that test name, and when a closed one matches, say "regressed, see <id>" and raise the priority by one), record it, name it in the report, and continue.
   - A gate that cannot run (a service, tool or credential is missing) is a stop with `needs_env`, not a pass.
4. **Findings.** Run `next-task-findings` for anything collected during the run that isn't filed yet, plus anything the full gate or the overall diff (`git diff origin/dev...HEAD`) shows outside the scope.
5. **Write documentation.** Keep it short, following the CLAUDE.md rule:
   - Code Map (`docs/CODE_MAP.md`): check that every added, moved or removed file has a correct one-line entry.
   - README.md: update only if setup, commands or features visible to users changed.
   - CLAUDE.md: update Build & Test or the rules only if they changed.
   - Export the beads right before this commit: `bd export -o .beads/issues.jsonl` (the file is only a snapshot; it is not updated on its own, and this run's beads are not closed yet). Check that the line count did not drop against `origin/dev` (`git diff --stat`): a big drop means this clone's database is behind, so stop and report instead of committing it (recovery: `next-task-branch` step 3).
   - Commit as `Document <epic title> (<epic-id>)` (bead runs: `Document <short summary> (<id>, <id>)`, naming only the committed beads), including `.beads/issues.jsonl`.
6. **Verify the run state.** `RS verify <unit>`: a deterministic check that the worktree is clean and on the run's branch, and that every committed child has its commit on the branch, a review PASS, a red-green result and passing focused tests, while no blocked or skipped child's commit is on it. Exit 1 lists the problems: fix what is a missing record of something that really happened (record it with `RS child`), and stop for anything else (a child committed without its review or tests is not pushed).
7. **Push to dev.**
   - `git fetch origin` and check `git merge-base --is-ancestor origin/dev HEAD`. If dev moved in the meantime, rebase again (step 1; conflicts stop). Then rerun the gate only for the areas that **both** the newly arrived commits (`git diff --name-only <old origin/dev>..origin/dev`) and this branch change, by the same area rules as `next-task-test full`. None in common: no rerun (each side was already tested on its own); say so in the report. The branch review is not repeated.
   - `git push origin HEAD:dev`. This is a fast-forward push; never use `--force` or `--force-with-lease` on `dev`. If it is rejected, stop and report.
   - Then `RS pushed <unit> --sha $(git rev-parse HEAD)`. If a backup of the branch was pushed, delete it: `git push origin --delete <branch>` (a failure is only reported).
8. **Close the beads**, only after a successful push: the code is on `dev` now.
   - Each landed child (or each landed bead given to `/next-task-beads`): `bd close <id> --reason "<one line: what was done> (<commit hash>)"`. Only close beads whose acceptance criteria were verified. Never close a blocked or skipped child.
   - Epic runs only: `bd close <epic> --reason "<one line summary>"`, but only once every child is closed (never after a partial landing).
   - Beads that aren't done stay open, and the epic stays open too. Say so in the report.
   - If a `bd close` fails, report it and go on: the code push stands. A `bd` command that hangs: give it `timeout 120`, and retry it once after a timeout.
   - Push the beads: `bd dolt push`. If it is rejected because another clone pushed first, run `bd dolt pull` once and push again. If that fails too, report it (the code push stands) and don't retry with force.
9. **Clean up** after a successful push, from the main repo (`MAIN`, see `next-task-branch`):
   - `git -C "$MAIN" worktree remove <WT>`. Without `--force`: it refuses if anything is uncommitted; then stop and report.
   - Check `git -C "$MAIN" merge-base --is-ancestor <branch> origin/dev`, then `git -C "$MAIN" branch -D <branch>`. The ancestor check is what makes `-D` safe; never skip it.
   - Update the local `dev` only if no worktree has it checked out: `git -C "$MAIN" fetch origin dev:dev` (git refuses on its own otherwise; that's fine, mention it).
   - Release the run lock: `cd "$MAIN" && node .claude/scripts/run-lock.mjs release <unit-id> --token <token>`. Exit 3 (the lock was taken over by another run) is only reported, never forced.
10. **CI** is not part of this skill. The `watch-ci` step belongs to the calling skill, and so does the `RS end` of a pushed run (it waits for the CI result).
