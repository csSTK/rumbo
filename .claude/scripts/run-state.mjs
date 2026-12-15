#!/usr/bin/env node
// Run state on disk for /next-task, /next-task-beads and /next-task-batch: what a run planned, what each child reached
// and how the run ended. It survives a restarted session, a compacted context and a removed worktree, so a run can be
// resumed from facts instead of from memory. Installed by wavework as .claude/scripts/run-state.mjs; needs only node
// and git.
//
//   node run-state.mjs start <unit> --kind <next-task|beads> --branch <branch> --worktree <path> --base <ref> [--units <id,id>]
//   node run-state.mjs child <unit> <bead> [--status <s>] [--wave <n>] [--model <m>] [--files <a,b>] [--round <n>]
//                      [--review PASS|FIX] [--red-green ok|exception|green-on-old] [--tests pass|fail]
//                      [--reason <text>] [--question <text>]
//   node run-state.mjs step <unit> <name>
//   node run-state.mjs backup <unit> --sha <sha>
//   node run-state.mjs pushed <unit> --sha <sha>
//   node run-state.mjs save-wip <unit> <bead> [--clean]
//   node run-state.mjs restore-wip <unit> <bead>
//   node run-state.mjs verify <unit>
//   node run-state.mjs end <unit> --result <ok|stopped|needs_decision|needs_env|already_done> [--reason <text>] [--result-only]
//   node run-state.mjs show <unit> | list
//   node run-state.mjs hook                (SessionStart hook: JSON on stdin)
//
// The state is <git common dir>/wavework-runs/<unit>.json, shared by every worktree. `end` also writes
// <unit>.result.json, a machine-readable summary for whoever started the run (e.g. an unattended runner).
//
// start        creates the state, or keeps the existing one when the run is not ended yet (a resume) and prints it.
// start        a run that stopped (ended, but its worktree and branch are still there) is resumed too.
// end          also works without a state (a run that stopped before `start`): it then writes only the result file;
//              `--result-only` does that even when a state exists (a stop because another live run holds the lock).
// child        `--status planned` never downgrades a committed or landed child (re-planning a resumed run).
// child        creates or updates one child. Statuses: planned, running, committed, blocked, skipped, landed.
// save-wip     saves a blocked child's uncommitted files (its `--files`, tracked and untracked) as a commit under
//              refs/wavework/wip/<bead>, without touching the index; `--clean` then resets those files to HEAD, so a
//              partial landing pushes only committed work.
// restore-wip  applies that saved work onto the current worktree and deletes the ref, only when it applies cleanly
//              (exit 1 changes nothing).
// verify       the deterministic check before a push: exit 0 ok, 1 problems (one per line).
// Exit 2: usage error, no git repository, or no state for the unit.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const STATUSES = ['planned', 'running', 'committed', 'blocked', 'skipped', 'landed'];
export const RESULTS = ['ok', 'stopped', 'needs_decision', 'needs_env', 'already_done'];
const KINDS = ['next-task', 'beads'];
const VALUES = { review: ['PASS', 'FIX'], redGreen: ['ok', 'exception', 'green-on-old'], tests: ['pass', 'fail'] };
const USAGE = 'usage: run-state.mjs start|child|step|backup|pushed|save-wip|restore-wip|verify|end|show <unit> ... | list | hook';

export class UsageError extends Error {}

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** `--key value` pairs after the positional arguments; a bare `--flag` is true. */
export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const positional = [];
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const key = camel(a.slice(2));
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) { opts[key] = next; i++; } else opts[key] = true;
  }
  return { command, positional, opts };
}

/** Absolute git common dir of the repository around `cwd`. */
export function gitCommonDir(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new UsageError(`not inside a git repository: ${cwd}`);
  }
}

export const stateDir = (commonDir) => path.join(commonDir, 'wavework-runs');
export const stateFile = (commonDir, unit) => path.join(stateDir(commonDir), `${unit}.json`);
export const resultFile = (commonDir, unit) => path.join(stateDir(commonDir), `${unit}.result.json`);
export const wipRef = (bead) => `refs/wavework/wip/${bead}`;

function id(value, what) {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new UsageError(`${what} must be an ID (letters, digits, ".", "_", "-"): ${value ?? '(missing)'}`);
  return value;
}

function need(opts, key, what = `--${key}`) {
  if (typeof opts[key] !== 'string' || opts[key] === '') throw new UsageError(`missing ${what}`);
  return opts[key];
}

function oneOf(value, allowed, what) {
  if (!allowed.includes(value)) throw new UsageError(`${what} must be ${allowed.join('|')}, got ${JSON.stringify(value)}`);
  return value;
}

const list = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean);

export function readState(commonDir, unit) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(commonDir, unit), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new UsageError(`state of ${unit} is unreadable: ${err.message}`);
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function load(commonDir, unit) {
  const state = readState(commonDir, unit);
  if (!state) throw new UsageError(`no run state for ${unit} (run \`run-state.mjs start ${unit} ...\` first)`);
  return state;
}

function git(cwd, args, { input, env } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, env: env ? { ...process.env, ...env } : process.env });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** Commits in base..HEAD whose subject contains `(<id>)` or `(<id>, ...)`/`(..., <id>)`. */
function commitsFor(worktree, range, bead) {
  const subjects = git(worktree, ['log', '--format=%h %s', range]).out.split('\n').filter(Boolean);
  const re = new RegExp(`\\((?:[^()]*, )?${bead.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:, [^()]*)?\\)\\s*$`);
  return subjects.filter((s) => re.test(s));
}

const counts = (children) => {
  const c = {};
  for (const ch of Object.values(children)) c[ch.status] = (c[ch.status] ?? 0) + 1;
  return STATUSES.filter((s) => c[s]).map((s) => `${c[s]} ${s}`).join(', ') || 'no children yet';
};

export function summary(state) {
  const lines = [
    `unit=${state.unit} kind=${state.kind} branch=${state.branch} worktree=${state.worktree}`,
    `base=${state.base} step=${state.step ?? '-'} started=${state.started}${state.ended ? ` ended=${state.ended} result=${state.result?.result}` : ''}`,
    `children: ${counts(state.children)}`,
  ];
  for (const [bead, ch] of Object.entries(state.children)) {
    const facts = [ch.status, ch.wave !== undefined ? `wave ${ch.wave}` : null, ch.model, ch.round ? `round ${ch.round}` : null,
      ch.review ? `review ${ch.review}` : null, ch.redGreen ? `red-green ${ch.redGreen}` : null, ch.tests ? `tests ${ch.tests}` : null,
      ch.wip ? `wip ${wipRef(bead)}` : null].filter(Boolean).join(', ');
    lines.push(`- ${bead}: ${facts}${ch.reason ? ` (${ch.reason})` : ''}${ch.question ? ` question: ${ch.question}` : ''}`);
  }
  if (state.backup) lines.push(`backup: ${state.backup.sha} at ${state.backup.at}`);
  if (state.pushed) lines.push(`pushed: ${state.pushed.sha} at ${state.pushed.at}`);
  return lines.join('\n');
}

/** The deterministic pre-push check. Returns the list of problems (empty: ok). */
export function verify(state) {
  const problems = [];
  const wt = state.worktree;
  if (!wt || !fs.existsSync(wt)) return [`worktree ${wt} does not exist`];
  const branch = git(wt, ['branch', '--show-current']).out;
  if (branch !== state.branch) problems.push(`worktree is on branch ${branch || '(detached)'}, the run's branch is ${state.branch}`);
  const dirty = git(wt, ['status', '--porcelain']).out;
  if (dirty) problems.push(`uncommitted changes in the worktree: ${dirty.split('\n').length} path(s) (commit them, or save-wip --clean a blocked child's work)`);
  if (git(wt, ['rev-parse', '--verify', '--quiet', `${state.base}^{commit}`]).code !== 0) {
    problems.push(`base ${state.base} is not a known commit (fetch it)`);
    return problems;
  }
  const range = `${state.base}..HEAD`;
  let committed = 0;
  for (const [bead, ch] of Object.entries(state.children)) {
    const found = commitsFor(wt, range, bead);
    if (ch.status === 'committed') {
      committed++;
      if (found.length === 0) problems.push(`${bead}: committed, but no commit "(${bead})" in ${range}`);
      if (ch.review !== 'PASS') problems.push(`${bead}: committed without a review PASS (last review: ${ch.review ?? 'none'})`);
      if (!['ok', 'exception'].includes(ch.redGreen)) problems.push(`${bead}: committed without a red-green result ok or exception (got ${ch.redGreen ?? 'none'})`);
      if (ch.tests !== 'pass') problems.push(`${bead}: committed without passing focused tests (got ${ch.tests ?? 'none'})`);
    } else if (ch.status !== 'landed' && found.length > 0) {
      problems.push(`${bead}: status ${ch.status}, but ${range} has its commit: ${found[0]}`);
    }
  }
  if (committed === 0) problems.push('no committed child to push');
  return problems;
}

function resumeContext(states, source) {
  const runs = states.map((s) => `- ${s.unit} (${s.kind}): step ${s.step ?? '-'}, ${counts(s.children)}, worktree ${s.worktree}${fs.existsSync(s.worktree ?? '') ? '' : ' (missing)'}`);
  const head = `wavework: ${states.length === 1 ? 'a run is' : `${states.length} runs are`} not finished:\n${runs.join('\n')}`;
  if (source === 'resume' || source === 'compact') {
    return `${head}\nIf this conversation was running one of them, continue it now without waiting for the user: run \`node .claude/scripts/run-state.mjs show <unit>\`, re-read the run's skill (next-task or next-task-beads) and pick up from the recorded step and children. A child recorded as running gets its implementer's report checked, or is handed off again.`;
  }
  return `${head}\nTo continue one, run its skill again with the same ID (\`/next-task <epic>\` or \`/next-task-beads <ids>\`): it resumes in the worktree.`;
}

/** Runs one command. Returns { code, out }. */
export function run({ command, positional, opts }, { commonDir, now = new Date(), stdin = '' } = {}) {
  const at = now.toISOString();
  if (command === 'list') {
    let names = [];
    try { names = fs.readdirSync(stateDir(commonDir)).filter((n) => n.endsWith('.json') && !n.endsWith('.result.json')); } catch { /* none */ }
    const out = names.map((n) => readState(commonDir, n.slice(0, -5))).filter(Boolean)
      .map((s) => `${s.unit} ${s.ended ? `ended ${s.result?.result}` : `active step=${s.step ?? '-'}`} ${counts(s.children)}`);
    return { code: 0, out: out.join('\n') || 'no runs' };
  }
  if (command === 'hook') {
    let input = {};
    try { input = JSON.parse(stdin || '{}'); } catch { /* not JSON: treat as empty */ }
    let names = [];
    try { names = fs.readdirSync(stateDir(commonDir)).filter((n) => n.endsWith('.json') && !n.endsWith('.result.json')); } catch { /* none */ }
    const active = names.map((n) => { try { return readState(commonDir, n.slice(0, -5)); } catch { return null; } }).filter((s) => s && !s.ended);
    if (active.length === 0) return { code: 0, out: '' };
    const context = resumeContext(active, input.source);
    return { code: 0, out: JSON.stringify({ systemMessage: context.split('\n').slice(0, 1 + active.length).join('\n'), hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }) };
  }

  const unit = id(positional[0], 'unit');
  const file = stateFile(commonDir, unit);

  if (command === 'start') {
    const existing = readState(commonDir, unit);
    const worktree = path.resolve(need(opts, 'worktree'));
    const branch = need(opts, 'branch');
    // A run that stopped keeps its worktree for the rerun: same worktree and branch still there means resume, even
    // after `end` (a stop in the finish). Only a run whose worktree is gone (pushed, or removed) starts fresh.
    const resumable = existing && (!existing.ended || (existing.worktree === worktree && existing.branch === branch && fs.existsSync(worktree)));
    if (resumable) {
      const state = { ...existing, branch, worktree, ended: null, result: null, resumed: at, updated: at };
      writeJson(file, state);
      return { code: 0, out: `resumed\n${summary(state)}` };
    }
    const state = {
      unit, kind: oneOf(need(opts, 'kind'), KINDS, '--kind'), units: opts.units ? list(opts.units).map((u) => id(u, '--units')) : [unit],
      branch, worktree, base: need(opts, 'base'),
      started: at, updated: at, step: 'branch', ended: null, children: {},
    };
    writeJson(file, state);
    return { code: 0, out: `started\n${summary(state)}` };
  }

  if (command === 'end' && (opts.resultOnly || !readState(commonDir, unit))) {
    // A run that stopped before `start` (lock held, beads diverged) still leaves a result for whoever started it.
    const result = oneOf(need(opts, 'result'), RESULTS, '--result');
    const reason = typeof opts.reason === 'string' ? opts.reason : null;
    writeJson(resultFile(commonDir, unit), {
      unit, kind: null, result, reason, branch: null, worktree: null, pushed: null, backup: null,
      landed: [], committed: [], blocked: [], skipped: [], questions: [], ended: at,
    });
    return { code: 0, out: `ended: ${result}${reason ? ` (${reason})` : ''} (result only, no run state touched)` };
  }

  const state = load(commonDir, unit);
  if (command === 'show') return { code: 0, out: summary(state) };

  if (command === 'child') {
    const bead = id(positional[1], 'bead');
    const ch = state.children[bead] ?? { status: 'planned' };
    let note = '';
    if (opts.status !== undefined) {
      const status = oneOf(opts.status, STATUSES, '--status');
      // Re-planning a resumed run must not forget work that is already committed or landed.
      if (status === 'planned' && ['committed', 'landed'].includes(ch.status)) note = ` (kept: already ${ch.status}, not planned again)`;
      else ch.status = status;
    }
    if (opts.wave !== undefined) ch.wave = Number(opts.wave);
    if (opts.round !== undefined) ch.round = Number(opts.round);
    if (opts.model !== undefined) ch.model = String(opts.model);
    if (opts.files !== undefined) ch.files = list(opts.files);
    for (const key of Object.keys(VALUES)) if (opts[key] !== undefined) ch[key] = oneOf(opts[key], VALUES[key], `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
    if (opts.reason !== undefined) ch.reason = String(opts.reason);
    if (opts.question !== undefined) ch.question = String(opts.question);
    if (opts.sha !== undefined) ch.sha = String(opts.sha);
    // A new attempt (running again) starts without the facts of the earlier one.
    if (opts.status === 'running' && opts.round === undefined && !note) { delete ch.review; delete ch.redGreen; delete ch.tests; delete ch.round; }
    ch.updated = at;
    state.children[bead] = ch;
    state.updated = at;
    writeJson(file, state);
    return { code: 0, out: `${bead}: ${ch.status}${note}` };
  }

  if (command === 'step') {
    state.step = need({ step: positional[1] }, 'step', 'step name');
    state.updated = at;
    writeJson(file, state);
    return { code: 0, out: `step=${state.step}` };
  }

  if (command === 'backup' || command === 'pushed') {
    const sha = need(opts, 'sha');
    state[command] = { sha, at };
    if (command === 'pushed') for (const ch of Object.values(state.children)) if (ch.status === 'committed') ch.status = 'landed';
    state.updated = at;
    writeJson(file, state);
    return { code: 0, out: `${command}=${sha}` };
  }

  if (command === 'save-wip' || command === 'restore-wip') {
    const bead = id(positional[1], 'bead');
    const ch = state.children[bead];
    if (!ch) throw new UsageError(`${bead} is not a child of ${unit}`);
    const wt = state.worktree;
    if (!fs.existsSync(wt)) throw new UsageError(`worktree ${wt} does not exist`);
    const ref = wipRef(bead);
    if (command === 'restore-wip') {
      if (git(wt, ['rev-parse', '--verify', '--quiet', ref]).code !== 0) return { code: 0, out: `no saved work for ${bead}` };
      const diff = spawnSync('git', ['diff', '--binary', `${ref}^`, ref], { cwd: wt });
      // Check first: a half-applied patch or conflict markers in the shared worktree would break the other children.
      const check = spawnSync('git', ['apply', '--check'], { cwd: wt, input: diff.stdout, encoding: 'utf8' });
      if (check.status !== 0) return { code: 1, out: `the saved work of ${bead} does not apply cleanly to this worktree; nothing changed, kept under ${ref}:\n${(check.stderr ?? '').trim()}` };
      const applied = spawnSync('git', ['apply'], { cwd: wt, input: diff.stdout, encoding: 'utf8' });
      if (applied.status !== 0) return { code: 1, out: `could not apply the saved work of ${bead} (kept under ${ref}):\n${(applied.stderr ?? '').trim()}` };
      git(wt, ['update-ref', '-d', ref]);
      delete ch.wip;
      ch.updated = at;
      writeJson(file, state);
      return { code: 0, out: `restored the saved work of ${bead}` };
    }
    if (!ch.files?.length) throw new UsageError(`${bead} has no --files recorded; record its file set first`);
    // A file set names files the child was going to create; a child that stopped early has not created them all.
    const present = ch.files.filter((f) => fs.existsSync(path.join(wt, f)) || git(wt, ['ls-files', '--error-unmatch', '--', f]).code === 0);
    if (present.length === 0) return { code: 0, out: `${bead}: none of its files exist; nothing to save` };
    const index = path.join(commonDir, `wavework-wip-${bead}.index`);
    const env = { GIT_INDEX_FILE: index };
    try {
      fs.rmSync(index, { force: true });
      let r = git(wt, ['read-tree', 'HEAD'], { env });
      if (r.code === 0) r = git(wt, ['add', '-A', '--', ...present], { env });
      if (r.code !== 0) throw new UsageError(`cannot stage ${bead}'s files: ${r.err}`);
      const tree = git(wt, ['write-tree'], { env });
      const head = git(wt, ['rev-parse', 'HEAD']).out;
      if (tree.out === git(wt, ['rev-parse', 'HEAD^{tree}']).out) return { code: 0, out: `${bead}: nothing uncommitted to save` };
      const commit = git(wt, ['commit-tree', tree.out, '-p', head, '-m', `WIP ${bead} (saved by run-state.mjs, not for pushing)`]);
      if (commit.code !== 0) throw new UsageError(`cannot save ${bead}'s work: ${commit.err}`);
      git(wt, ['update-ref', ref, commit.out]);
    } finally {
      fs.rmSync(index, { force: true });
    }
    ch.wip = true;
    ch.updated = at;
    writeJson(file, state);
    let out = `saved ${bead}'s uncommitted work as ${ref}`;
    if (opts.clean) {
      const tracked = git(wt, ['ls-files', '-z', '--', ...present]).out.split('\0').filter(Boolean);
      if (tracked.length) git(wt, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked]);
      const untracked = git(wt, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...present]).out.split('\0').filter(Boolean);
      for (const f of untracked) fs.rmSync(path.join(wt, f), { force: true });
      out += `; reset ${tracked.length + untracked.length} path(s) to HEAD`;
    }
    return { code: 0, out };
  }

  if (command === 'verify') {
    const problems = verify(state);
    return problems.length ? { code: 1, out: problems.map((p) => `FAIL ${p}`).join('\n') } : { code: 0, out: 'verify: ok' };
  }

  if (command === 'end') {
    const result = oneOf(need(opts, 'result'), RESULTS, '--result');
    const pick = (status) => Object.entries(state.children).filter(([, c]) => c.status === status);
    const summaryJson = {
      unit, kind: state.kind, result, reason: typeof opts.reason === 'string' ? opts.reason : null,
      branch: state.branch, worktree: state.worktree, pushed: state.pushed?.sha ?? null, backup: state.backup?.sha ?? null,
      landed: pick('landed').map(([b]) => b),
      committed: pick('committed').map(([b]) => b),
      blocked: pick('blocked').map(([bead, c]) => ({ bead, reason: c.reason ?? null, wip: c.wip ? wipRef(bead) : null })),
      skipped: pick('skipped').map(([b]) => b),
      questions: Object.entries(state.children).filter(([, c]) => c.question).map(([bead, c]) => ({ bead, question: c.question })),
      ended: at,
    };
    state.ended = at;
    state.result = { result, reason: summaryJson.reason };
    state.updated = at;
    writeJson(file, state);
    writeJson(resultFile(commonDir, unit), summaryJson);
    return { code: 0, out: `ended: ${result}${summaryJson.reason ? ` (${summaryJson.reason})` : ''}` };
  }

  throw new UsageError(USAGE);
}

function main() {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.command === 'hook') {
      // A SessionStart hook must never fail the session: any problem means "say nothing".
      try {
        let stdin = '';
        try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }
        let cwd = process.cwd();
        try { const c = JSON.parse(stdin || '{}').cwd; if (typeof c === 'string' && fs.existsSync(c)) cwd = c; } catch { /* keep cwd */ }
        const { out } = run(parsed, { commonDir: gitCommonDir(cwd), stdin });
        if (out) console.log(out);
      } catch { /* silent */ }
      return;
    }
    const { code, out } = run(parsed, { commonDir: gitCommonDir() });
    console.log(out);
    process.exitCode = code;
  } catch (err) {
    console.error(`run-state: ${err.message}`);
    process.exitCode = 2;
  }
}

// Real paths on both sides: node resolves import.meta.url, argv[1] may go through a symlink (macOS /var, a linked checkout).
function isMain() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) main();
