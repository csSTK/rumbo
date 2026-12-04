---
name: next-task-branch
description: Step 1 of /next-task, /next-task-beads and /next-task-batch. Creates the working branch in its own git worktree from the latest origin/dev, so parallel sessions and sub-agents never share a checkout. Normally invoked by those skills, not directly.
---

# next-task-branch

**Input:** a unit ID (the epic ID, or for `/next-task-beads` the first bead ID), a branch prefix (`epic` or `task`) and a title for the slug.

A branch belongs to a checkout, not to an agent. Every run therefore gets its **own worktree**; the main checkout is never switched, so other sessions working there are not disturbed and nothing lands on the wrong branch.

1. **Find the main repo:** `MAIN=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")`. The worktree path is `WT=$(dirname "$MAIN")/rumbo-<unit-id>`, e.g. `../rumbo-rumbo-cxk`.
2. **Lock the unit:** `cd "$MAIN" && node .claude/scripts/run-lock.mjs acquire <unit-id> --worktree "$WT"`. It prints `token=<token>`: keep the token with the worktree path for the whole run; the calling skill releases the lock with it when the run ends. Exit 3 means another run holds the unit and prints since when, on which host and in which worktree: **stop**. Never run two sessions on one unit. If the user says that run is gone (crashed, closed), ask once with AskUserQuestion, "Don't take over" first and default, "Take over" second; only on "Take over" rerun the command with `--force`. If node can't find the script, the main checkout is on a commit from before wavework 0.8.0: stop and say so (run `npx wavework update` and commit `.claude/`).
3. **Fetch dev and the beads:** `git -C "$MAIN" fetch origin dev`. Never base the branch on the current branch, `HEAD` or the local `dev`. Then `cd "$MAIN" && bd dolt pull`, so the run plans against the beads every other clone has pushed (each clone keeps its own database; they only meet through `bd dolt push`/`pull`). If the pull fails or reports a conflict, stop and report it: don't create or close beads on a database that has diverged.
4. **Create branch and worktree in one step:** `git -C "$MAIN" worktree add -b <prefix>/<unit-id>-<slug> "$WT" origin/dev`. The slug is 2–5 lowercase words from the title joined by hyphens, e.g. `epic/rumbo-yy7-project-skeleton`.
   - **Resume:** if `WT` already exists (`git worktree list`) and has a `<prefix>/<unit-id>-*` branch checked out, reuse it instead of failing: skip steps 3–4 (but still lock in step 2), don't touch its commits or uncommitted changes, and report "resumed" with `git status --short` and `git log --oneline origin/dev..HEAD`. A blocked bead's work is still there.
   - **Pushed, not closed:** on a resume, `git -C "$MAIN" fetch origin dev`. If the last commit in `<WT>` is the run's `Document ... (<unit-id>...)` commit and `git -C <WT> merge-base --is-ancestor HEAD origin/dev` succeeds, an earlier run pushed but stopped before closing its beads: report "pushed, not closed". The caller then goes straight to `next-task-finish` step 6.
   - If the path or branch exists in any other way (other branch in the path, branch without worktree), ask the user whether to resume or start fresh. Starting fresh deletes the old worktree and branch, so confirm first, and never remove a worktree with uncommitted changes.
   - Uncommitted changes in the main checkout are not your concern: they stay there and are not carried over.
5. **From now on, work only in `$WT`.** Start every Bash command with `cd <WT> &&` and use absolute paths under `<WT>` for Read/Edit/Write. Never run `git switch`/`checkout` anywhere.
6. Report the lock token, the branch name, the worktree path and the `origin/dev` commit it starts from (`git -C "$MAIN" rev-parse --short origin/dev`).
