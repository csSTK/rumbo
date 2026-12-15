---
name: text-to-task
description: Turn a free-text feature request, idea or bug description into beads tasks — one epic per request with child tasks that carry the implementation. First checks whether the text is scoped well enough; if not, asks the user targeted questions instead of creating vague tasks. For large requests (or with --council) a council of independent read-only sub-agents (architect, skeptic, test critic) critiques the breakdown before any bead is created. Use when the user wants to plan work, create tasks/beads/issues from a description, or says "text-to-task".
---

# text-to-task

Turn the user's text into an epic with implementable child tasks in beads (`bd`). This is planning work: per the Model Policy in CLAUDE.md it belongs on the `opus` model. If the session isn't on `opus`, say so and suggest `/model opus` before continuing. Never implement anything here.

Input: the text after the command (`$ARGUMENTS`), or the user's latest message if that's empty. Remove the flags `--council` (always run the council, step 3) and `--no-council` (never run it) from the text first.

## 1. Gather context (cheap, targeted)

- Read CLAUDE.md: the working rules, model policy, architecture and security sections. Grep `docs/CODE_MAP.md` to find affected files; only open code if the map isn't enough.
- Read the project's list of open decisions, if it has one (CLAUDE.md says where).
- Run `bd list --status open` and check for existing epics/tasks that already cover the request. Extend or reference them instead of creating duplicates.

## 2. Scope check — decide before creating anything

The text is **scoped enough** only if you can answer all of these without guessing:

1. **Goal:** what observable outcome is wanted, and for whom (which kind of user or role)?
2. **Boundaries:** what is in and out of this request?
3. **Placement:** which area of the codebase (backend|frontend) and which modules inside it?
4. **Acceptance:** can you write concrete, testable acceptance criteria for every child task?
5. **Decisions:** does it depend on an open decision or on something CLAUDE.md doesn't settle? Open decisions are never guessed.
6. **Conflicts:** does it contradict CLAUDE.md (out-of-scope items, security rules, architecture rules)?

If any answer is missing:
- **Do not create beads** for the unclear parts.
- Ask the user with AskUserQuestion: at most 4 specific questions, each with concrete options and your recommendation first. Never ask what CLAUDE.md or the code already answers.
- If parts of the text are clear and independent of the open questions, say which ones and offer to create those now.
- If the text conflicts with CLAUDE.md, name the conflict and ask; don't silently adapt it.

Once the answers are in, re-run the check, then continue.

## 3. Council

A council is several independent sub-agents that look at the same request from different angles before you break it down. It catches what a single planner misses (hidden coupling, untestable criteria, missing children) at the cheapest moment: before any bead exists.

**When:** with `--council` always; with `--no-council` never. Otherwise run it only when the request is large: you expect 4 or more children, it touches more than one area (backend|frontend), or it touches the security or architecture rules of CLAUDE.md. For anything smaller skip it and say so in one line ("Council skipped: small request").

**Seats.** Start all of them **in one message** (several Agent calls, so they run in parallel), each with `subagent_type: "general-purpose"` and `model: "sonnet"`:

| Seat | Question | Returns |
|---|---|---|
| Architect | What is the simplest breakdown that follows CLAUDE.md's architecture and build order? | Children: title, files (existing or intended path), `model:haiku` or `model:sonnet`, depends on. At most 8. |
| Skeptic | What goes wrong? Hidden coupling, data or schema changes, concurrency, security, things the request leaves unsaid, overlap or conflict with open beads. | Risks: where (file or module), what happens, and the mitigation as an acceptance criterion, a child, or an out-of-scope note. At most 6, worst first. |
| Test critic | How will each observable outcome be proven? | Per outcome: a testable acceptance criterion and the test that proves it (unit, integration or e2e, and where it lives). Flags parts that can't be tested as stated, and criteria a test could pass on the old code. |

Seat prompt (the same for every seat, plus its row from the table):

```
You are the <seat> seat of a planning council for this repository. Other seats work in parallel; you don't see their answers and they don't see yours.
Request: <the user's text>
Scope decisions so far: <the answers from step 2, or "none">
Starting points: <the files and modules you found in step 1, as paths>
Read CLAUDE.md first. Grep docs/CODE_MAP.md to find files; open code only where you need it. `bd list --status open` and `bd show <id>` are allowed.
Read-only: no Edit/Write, no `bd` writes, no git changes, no test or build runs.
Answer only your question, in at most 300 words, in the "Returns" format. No preamble.
```

Never paste one seat's answer into another seat's prompt: independent answers are the point.

**Synthesis (you):**
- Take the Architect's breakdown as the skeleton. Add the Skeptic's mitigations as criteria, children or out-of-scope notes, and use the Test critic's criteria and tests per child.
- A seat's point that contradicts CLAUDE.md or a scope decision from step 2 is dropped, not adopted.
- Real disagreements (two seats want different shapes, or a risk only the user can weigh) and new open questions go to the user with AskUserQuestion: at most 4 questions, concrete options, your recommendation first. Points you can settle from CLAUDE.md or the code you settle yourself.
- Write the risks you accepted and the decisions from this step into the epic description under "Council:" (one line each).

## 4. Break it down

**One epic per request** (`-t epic`): the "what and why". Description holds the goal, scope (in/out) and any decisions made during the scope check. Acceptance criteria describe the user-visible result. The epic carries no implementation itself.

**Size:** one `/next-task` run takes at most 15 children (`run.maxChildren`); a bigger epic needs several runs. When a request needs more, split it into several epics of at most that size, each a usable step on its own, chained with `bd dep add <later epic> <earlier epic>` so `/next-task-batch` runs them in order. Never add sub-epics under an epic: `/next-task` runs only an epic's direct children.

**Child tasks** (`--parent <epic>`, `-t task`, or `-t bug` for defects) carry all the implementation. Each child must:
- Be completable by one implementer agent in one session: one coherent change, typically one module and layer. Split work in different areas into separate children.
- Include its own tests in the acceptance criteria. No separate "write tests" tasks.
- Name the files or packages to touch, taken from the code map (for new files: the intended path).
- Have testable acceptance criteria as a bullet list.
- Carry a model label per the model policy (`model:haiku` or `model:sonnet`):
  - `haiku`: Small, well-specified, low-risk changes: boilerplate, simple entities/DTOs, renames, config tweaks, docs, straightforward tests. Never for auth, sessions, sharing or permissions, crypto, AI keys, LLM calls, inbound email, offline sync or geo/routing logic.
  - `sonnet`: Everything else: multi-file features, non-trivial logic, debugging, refactors, streaming, and always auth, sessions, sharing or permissions, crypto, AI keys, LLM calls and prompt handling, inbound email parsing, offline sync and geo/routing logic. When unsure, use sonnet.
- For UI children (files under `frontend/`): name `apple-design` in the description and add an acceptance criterion that the UI follows the apple-design skill. If the work needs a new library, say so explicitly in the child.
- Respect the build order and the architecture rules in CLAUDE.md (for example a schema migration is its own child, ahead of the code that needs it).

Wire ordering with dependencies between children (`bd dep add <later> <earlier>`) only where one truly needs the other first, so independent children stay parallelizable in `bd ready`.

Priority: inherit from the request (default P2). Use P1 only when the user says it's urgent or it blocks other work.

## 5. Create

Run `bd dolt pull` first, so new IDs don't collide with beads another clone already created. If it fails or reports a conflict, stop and report it.

Create the epic first, then the children, capturing IDs with `--silent`:

```bash
EPIC=$(bd create "<epic title>" -t epic -p 2 --silent \
  -d "<goal, scope in/out, decisions>" \
  --acceptance "<user-visible result>")

T1=$(bd create "<child title>" -t task -p 2 --parent "$EPIC" -l model:sonnet --silent \
  -d "<what and where: files/packages>" \
  --acceptance "- <criterion>
- <tests that must exist and pass>")

bd dep add "$T2" "$T1"   # only if T2 really needs T1 first
```

Titles: imperative and specific ("Add a migration that creates the users table", not "Users DB stuff").

## 6. Report

Keep it short. Show the tree (`bd list --parent <epic> --pretty`), mention any assumptions you made, which council seats ran (or why the council was skipped) and what changed because of them, list anything you deliberately left out or deferred, and name which children are ready to start. Do not commit. Run `bd dolt push` after creating the beads so other clones see them (on a rejection: `bd dolt pull`, then push again; report if it still fails). `.beads/issues.jsonl` is exported by the next `next-task-finish`.
