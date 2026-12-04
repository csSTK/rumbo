#!/usr/bin/env node
// One lock per work unit (an epic ID, or the first bead ID of /next-task-beads), so two sessions can't run the same
// unit at once. Installed by wavework as .claude/scripts/run-lock.mjs; needs only node and git.
//
//   node run-lock.mjs acquire <unit> [--worktree <path>] [--force]
//   node run-lock.mjs release <unit> --token <token>
//   node run-lock.mjs status <unit>
//
// The lock is <git common dir>/wavework-locks/<unit>.json, shared by every worktree of the repository and created
// atomically (exclusive create), so of two sessions starting together exactly one gets it.
//
// acquire  exit 0 and `token=<token>` when the lock was free. Exit 3 and the holder (`held: ...`) when another run
//          holds it. `--force` takes the lock over (only after the user confirmed the other run is gone) and prints
//          the previous holder plus the new token.
// release  exit 0 when the lock was released or was not held. Exit 3, lock untouched, when the token doesn't match
//          (the lock was taken over: it belongs to another run now).
// status   exit 0 and `free`, or exit 3 and the holder.
// Exit 2: usage error or no git repository.

import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SAFE_UNIT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const USAGE = 'usage: run-lock.mjs acquire <unit> [--worktree <path>] [--force] | release <unit> --token <token> | status <unit>';

export class UsageError extends Error {}

/** @param {string[]} argv arguments after the script name */
export function parseArgs(argv) {
  const [command, unit, ...rest] = argv;
  if (!['acquire', 'release', 'status'].includes(command)) throw new UsageError(USAGE);
  if (!unit || !SAFE_UNIT.test(unit)) throw new UsageError(`unit must be a bead ID (letters, digits, ".", "_", "-"): ${unit ?? '(missing)'}`);
  const opts = { command, unit, force: false, token: null, worktree: null };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--force' && command === 'acquire') opts.force = true;
    else if (arg === '--worktree' && command === 'acquire' && rest[i + 1]) opts.worktree = rest[++i];
    else if (arg === '--token' && command === 'release' && rest[i + 1]) opts.token = rest[++i];
    else throw new UsageError(`unexpected argument ${arg}\n${USAGE}`);
  }
  if (command === 'release' && !opts.token) throw new UsageError(`release needs --token\n${USAGE}`);
  return opts;
}

/** Absolute git common dir of the repository around `cwd` (the same for the main checkout and every worktree). */
export function gitCommonDir(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new UsageError(`not inside a git repository: ${cwd}`);
  }
}

export const lockFile = (commonDir, unit) => path.join(commonDir, 'wavework-locks', `${unit}.json`);

function readHolder(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return { unreadable: true }; // a torn or foreign file still counts as held
  }
}

function age(since, now) {
  const ms = now - Date.parse(since);
  if (!Number.isFinite(ms) || ms < 0) return 'unknown age';
  const min = Math.floor(ms / 60000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

export function describe(holder, now = Date.now()) {
  if (holder.unreadable) return 'held: unreadable lock file';
  return `held: unit=${holder.unit} since=${holder.since} (${age(holder.since, now)} ago) host=${holder.host} worktree=${holder.worktree ?? '-'}`;
}

/**
 * Runs one command against the lock directory below `commonDir`. Returns `code` (exit code) and `out` (stdout text).
 */
export function run(opts, { commonDir, now = Date.now(), host = os.hostname() } = {}) {
  const file = lockFile(commonDir, opts.unit);
  if (opts.command === 'status') {
    const holder = readHolder(file);
    return holder ? { code: 3, out: describe(holder, now) } : { code: 0, out: 'free' };
  }
  if (opts.command === 'release') {
    const holder = readHolder(file);
    if (!holder) return { code: 0, out: 'not held' };
    if (holder.token !== opts.token) return { code: 3, out: `not released, the lock belongs to another run (taken over?) ${describe(holder, now)}` };
    fs.rmSync(file, { force: true });
    return { code: 0, out: 'released' };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomBytes(4).toString('hex');
  const body = `${JSON.stringify({ unit: opts.unit, token, since: new Date(now).toISOString(), host, worktree: opts.worktree }, null, 2)}\n`;
  const previous = readHolder(file);
  if (opts.force) {
    const tmp = `${file}.${token}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
    return { code: 0, out: `${previous ? `taken over from ${describe(previous, now)}\n` : ''}token=${token}` };
  }
  try {
    fs.writeFileSync(file, body, { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    return { code: 3, out: describe(readHolder(file) ?? { unreadable: true }, now) };
  }
  return { code: 0, out: `token=${token}` };
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const { code, out } = run(opts, { commonDir: gitCommonDir() });
    console.log(out);
    process.exitCode = code;
  } catch (err) {
    console.error(`run-lock: ${err.message}`);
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
