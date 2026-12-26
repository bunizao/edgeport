// `edgeport up` runs the agent, and the dev server if asked, behind the
// terminal: it returns once the preview answers, says its address in two lines
// and leaves everything else in a log. Made for coding agents, whose commands
// must end and for whom every printed line costs tokens.
//
// A running agent notes where it serves in a state file, one per checkout, so
// `say`, `pair`, `inbox`, `up` and `down` find it without being told the edge.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_PATH, AGENT_SESSION_HEADER } from './protocol';
import { sessionDir } from './session';

/** A process, and when it began: a number alone may be another process by now. */
interface Process {
  pid: number;
  born: string;
}

export interface Running extends Process {
  /** Public URL the agent serves now. */
  edge: string;
  origin: string;
  session: string;
}

/** The dev server and agent that `up` started, each the leader of its own process group. */
type Started = (Process & { name: string })[];

export interface StateFiles {
  running: string;
  started: string;
  log: string;
}

function checkout(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return realpathSync(cwd);
  }
}

export function stateFiles(cwd = process.cwd(), dir = sessionDir()): StateFiles {
  const key = createHash('sha256').update(checkout(cwd)).digest('hex').slice(0, 12);
  return { running: join(dir, `run-${key}.json`), started: join(dir, `up-${key}.json`), log: join(dir, `${key}.log`) };
}

function born(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

const alive = (one: Process): boolean => one.born !== '' && one.born === born(one.pid);

function read<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Whole or not at all: another command may be reading. */
function write(file: string, value: object): void {
  try {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.${process.pid}`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${file}.${process.pid}`, file);
  } catch {
    // read-only home: the other commands need --edge then
  }
}

/** For the agent itself, once the edge has accepted it. */
export function noteRunning(files: StateFiles, where: Omit<Running, keyof Process>): void {
  write(files.running, { pid: process.pid, born: born(process.pid), ...where } satisfies Running);
}

export function forgetRunning(files: StateFiles): void {
  if (read<Running>(files.running)?.pid === process.pid) rmSync(files.running, { force: true });
}

/** The agent of this checkout, if it still runs and has reached the edge. */
export function findRunning(files: StateFiles): Running | undefined {
  const running = read<Running>(files.running);
  return running && alive(running) ? running : undefined;
}

/** The last lines of a log, without colours, and with a run of equal lines said once. */
export function tail(log: string, lines = 15): string {
  const all = log
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd().slice(0, 200));
  return all.filter((line, index) => line && line !== all[index - 1]).slice(-lines).join('\n');
}

export interface UpOptions {
  files: StateFiles;
  origin: string;
  secret: string;
  /** Page to wait for, e.g. `/blog`. */
  path: string;
  /** How to start the agent: the program and its arguments. */
  agent: string[];
  /** How to start the dev server, unless something answers at the origin already. */
  server?: string[];
  limitMs: number;
}

export type UpResult = { ok: true; url: string; status: number; edge: string } | { ok: false; error: string; log: string };

async function answers(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(url, { headers: { accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(60_000) });
    await response.body?.cancel();
    return response.status;
  } catch {
    return undefined;
  }
}

async function connected(running: Running, secret: string): Promise<boolean> {
  try {
    const response = await fetch(new URL(AGENT_PATH, running.edge), {
      headers: { authorization: `Bearer ${secret}`, [AGENT_SESSION_HEADER]: running.session },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const state = (await response.json()) as { agentConnected?: boolean; yours?: boolean };
    return Boolean(state.agentConnected && state.yours);
  } catch {
    return false;
  }
}

/** Starts what does not run yet and waits until the preview answers. */
export async function up(options: UpOptions): Promise<UpResult> {
  const { files, origin } = options;
  const page = new URL(options.path, origin).href;
  const until = Date.now() + options.limitMs;
  const started = (read<Started>(files.started) ?? []).filter(alive);
  const gone: string[] = [];
  const start = (name: string, command: string[]) => {
    if (started.some((one) => one.name === name)) return;
    mkdirSync(join(files.log, '..'), { recursive: true, mode: 0o700 });
    const log = openSync(files.log, started.length ? 'a' : 'w', 0o600);
    const child = spawn(command[0]!, command.slice(1), { detached: true, stdio: ['ignore', log, log] });
    child.on('error', (error) => gone.push(`${name}: ${error.message}`));
    child.on('exit', (code) => gone.push(`${name} stopped${code === null ? '' : ` with exit code ${code}`}`));
    child.unref();
    if (child.pid) started.push({ name, pid: child.pid, born: born(child.pid) });
    write(files.started, started);
  };
  const failed = (error: string): UpResult => ({ ok: false, error, log: tail(readText(files.log)) });

  let running = findRunning(files);
  if (running && running.origin !== origin) return failed(`an agent of this checkout serves ${running.origin} at ${running.edge}. Run edgeport down first`);
  if (options.server && (await answers(page)) === undefined) start('the dev server', options.server);
  if (!running) start('the agent', options.agent);

  let status: number | undefined;
  // One that has just begun wrote its note when the edge accepted it.
  let linked = running === undefined;
  for (;;) {
    if (gone.length) return failed(gone.join(', '));
    running = findRunning(files);
    [status, linked] = await Promise.all([
      status ?? answers(page),
      linked || (running !== undefined && connected(running, options.secret)),
    ]);
    if (status !== undefined && status >= 500) return failed(`${page} answers ${status}`);
    if (status !== undefined && linked && running) return { ok: true, url: new URL(options.path, running.edge).href, status, edge: running.edge };
    if (Date.now() > until) return failed(status === undefined ? `nothing answers at ${origin}` : 'the agent does not reach the edge');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Stops what `up` started, or a lone agent, and waits until it is gone, so that
 * an `up` right after finds the port free. Returns whether anything ran.
 */
export async function down(files: StateFiles, graceMs = 5_000): Promise<boolean> {
  const started = (read<Started>(files.started) ?? []).filter(alive);
  const agent = findRunning(files);
  // What `up` started leads a process group of its own.
  const targets: [Process, number][] = started.map((one) => [one, -one.pid]);
  if (agent && !started.some(({ pid }) => pid === agent.pid)) targets.push([agent, agent.pid]);
  const left = () => targets.filter(([one]) => alive(one));
  const send = (signal: NodeJS.Signals) => {
    for (const [, id] of left()) {
      try {
        process.kill(id, signal);
      } catch {
        // it ended meanwhile
      }
    }
  };
  send('SIGTERM');
  for (const until = Date.now() + graceMs; left().length && Date.now() < until; ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  send('SIGKILL');
  rmSync(files.started, { force: true });
  return targets.length > 0;
}
