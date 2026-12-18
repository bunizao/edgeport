// The agent's session ties paired browsers and panel messages to one agent.
// Keeping it in a small state file lets a restarted agent (a dev container
// waking up, a crashed process) pick up where it left off: same paired
// browsers, same panel history, same wildcard hostname. `--new-session`
// starts over and revokes every pairing.

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SESSION = /^[a-f0-9-]{36}$/;

export function sessionDir(env = process.env): string {
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'edgeport');
}

/** One session per checkout, edge and name. */
export function sessionFile(parts: { cwd: string; edge: string; label?: string }, dir = sessionDir()): string {
  const key = createHash('sha256').update(`${parts.cwd}\n${parts.edge}\n${parts.label ?? ''}`).digest('hex').slice(0, 24);
  return join(dir, `session-${key}`);
}

/** Reads the saved session, or saves a new one. Returns whether it was kept. */
export function loadSession(file: string, fresh = false): { session: string; kept: boolean } {
  if (!fresh) {
    try {
      const saved = readFileSync(file, 'utf8').trim();
      if (SESSION.test(saved)) return { session: saved, kept: true };
    } catch {
      // first run
    }
  }
  const session = randomUUID();
  try {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${session}\n`, { mode: 0o600 });
  } catch {
    // read-only home: this process still works, the next one starts over
  }
  return { session, kept: false };
}
