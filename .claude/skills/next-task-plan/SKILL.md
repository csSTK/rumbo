---
name: next-task-plan
description: Steps 2 and 4 of /next-task and /next-task-beads. Validates the beads of a work set (an epic's children or a list of beads), then plans the implementation as parallel waves with a model and file set per child task, plus the hand-off prompt for implementer sub-agents. Normally invoked by the next-task skill, not directly.
---

# next-task-plan

The **work set** is either an epic's children (`/next-task`) or the beads passed to `/next-task-beads`. Below, "child" means a bead of the work set and "inside the set" replaces "inside the epic".

## Part 1: Check the beads tasks

1. Epic run: `bd show <epic>` must be an epic that's `open` or `in_progress`, and `bd list --parent <epic>` lists the children. Bead run: each given ID must exist and must not be an epic (point to `/next-task` for those).
2. Ignore beads that are already `closed`. On a rerun, `blocked` children count as open: re-plan them and reclaim each with `bd update <id> --status in_progress` before handing it off.
   - **Already committed in this run** (a resumed run): a child with a commit `(<child-id>)` in `git -C <WT> log origin/dev..HEAD --format='%h %s'` is done here; don't plan it again (the run state keeps it committed).
   - **Already landed:** for each open child, `git -C <WT> log origin/dev --format='%h %s' | grep -F "(<child-id>)"`. A match means its commit already reached `dev` (an earlier run pushed it and stopped before closing the bead, or another session did the work): don't implement it again. Close it with `bd close <child-id> --reason "already on dev (<hash>)"` and name it in the report. Check the match is that exact ID (`(x-1)` is not `(x-1.2)`).
3. For each open child, `bd show <child>` must have:
   - a clear description and testable acceptance criteria
   - a `model:haiku` or `model:sonnet` label
   - no unresolved open decision

   If any child fails this, **stop** and tell the user which child and what's missing. Suggest `/text-to-task` to fix it. Don't patch the beads yourself.
4. Blockers outside the set, from `bd dep list <child>`: if a child depends on an issue outside the set that's still open, **stop** and report it.
5. If no open children are left and none is committed in this run, skip straight to `next-task-finish` (**Nothing to land**): it only closes the epic (bead run: reports that nothing is left and removes the empty worktree), and the run ends `already_done`. If children are committed in this run but none is open (a resumed run), go to `next-task` step 7.

## Part 2: Plan the implementation

Grep `docs/CODE_MAP.md` (read only the parts you need), plus the paths named in each child, to work out the **file set** each child will touch. Only read code where the map isn't enough.

**Run size:** at most 15 children per run (`run.maxChildren`), so a run lands in hours, not days. With more open children, plan the first 15 in wave order (earlier waves first, never a child without the children it depends on); the others stay open for the next run of the same command. Say how many are left in the plan table.

Build **waves**:
- Wave 1 holds the children with no open dependencies inside the epic. The next wave holds the children whose dependencies are all in earlier waves. Continue the same way.
- Children in the same wave run in parallel only if their file sets don't overlap. Shared files count as overlapping: build and dependency manifests (lockfiles included), shared configuration, `CLAUDE.md`, `README.md`. If two overlap, move one into the next wave.
  - Exception: Code Map lines in `docs/CODE_MAP.md`. Tell parallel agents to edit only their own lines; you resolve conflicts while committing.

A child's **file set** includes its test files: the red-green check runs with `--files <file set>`, and `run-state.mjs save-wip` saves exactly these paths.

Record each planned child: `RS child <unit> <child> --status planned --wave <n> --model <model> --files <path>,<path>` (`RS` as in `next-task`, **Run state**).

Show the plan to the user as a short table: wave, child, model, file set, plus the worktree path. Then continue without waiting, unless the plan surfaced a problem.

**Saved work of an earlier run:** a child blocked in an earlier run may have its uncommitted work under `refs/wavework/wip/<child>` (`git rev-parse --verify --quiet refs/wavework/wip/<child>`). Right before handing it off, `RS restore-wip <unit> <child>` puts that work back into `<WT>`, and its prompt gets the extra line below. Exit 1 (it does not apply cleanly) keeps the ref: hand off without it and say so in the report.

## Hand-off prompt (one per child)

Use the agent matching the label (`implementer-sonnet` or `implementer-haiku`) and send this prompt:

```
Role: implement
Implement bead <child-id> in worktree <absolute worktree path> on branch <branch>. Work only there: start every Bash command with `cd <worktree> &&`, use absolute paths under it, never switch branches. Follow .claude/skills/next-task-implement/SKILL.md exactly.
Your file set: <paths>. Other agents are working in parallel on: <other children's paths>. Don't touch those.
Do not commit, push or close the bead. Report back as that skill describes, including out-of-scope findings.
```

With restored work, add: `An earlier attempt's uncommitted work is already in your files; bd show <child-id> says in its notes why it stopped. Continue from it, or redo it where it was wrong.`

The first line, `Role: <role>`, tells the dashboard which step a sub-agent was started for; every sub-agent prompt of the pipeline starts with one (`implement`, `review-<lens>`, `fix`, `gate`).

Record: `child-start` (see `next-task` step 5) is written by the orchestrator when it sends this prompt.
