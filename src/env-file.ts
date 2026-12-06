// Reads and updates dotenv files without disturbing other lines, so setup
// can hand the secret to the agent's next run without ever printing it.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, appendFileSync, chmodSync } from 'node:fs';
import path from 'node:path';

export function readEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2]!;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[match[1]!] = value;
  }
  return out;
}

/** Sets keys in a dotenv file, replacing existing lines and appending new ones. */
export function writeEnvFile(file: string, values: Record<string, string>): void {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const pending = new Map(Object.entries(values));
  const updated = lines.map((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && pending.has(match[1]!)) {
      const value = pending.get(match[1]!)!;
      pending.delete(match[1]!);
      return `${match[1]}=${value}`;
    }
    return line;
  });
  while (updated.length && updated[updated.length - 1] === '') updated.pop();
  for (const [key, value] of pending) updated.push(`${key}=${value}`);
  writeFileSync(file, `${updated.join('\n')}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort on filesystems without modes
  }
}

/**
 * Makes sure git will not pick the file up. Returns what it did, or null when
 * the file is not inside a git work tree.
 */
export function ensureGitIgnored(file: string): 'already-ignored' | 'added-to-gitignore' | null {
  const dir = path.dirname(path.resolve(file));
  let root: string;
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return null;
  }
  try {
    execFileSync('git', ['check-ignore', '-q', path.resolve(file)], { cwd: root, stdio: 'ignore' });
    return 'already-ignored';
  } catch {
    const relative = path.relative(root, path.resolve(file)).split(path.sep).join('/');
    const gitignore = path.join(root, '.gitignore');
    const prefix = existsSync(gitignore) && !readFileSync(gitignore, 'utf8').endsWith('\n') ? '\n' : '';
    appendFileSync(gitignore, `${prefix}${relative}\n`);
    return 'added-to-gitignore';
  }
}

/** A secret inherited from the environment needs an equally trusted destination. */
export function readEdgeConfig(options: {
  edge?: string;
  envFile?: string;
  env?: NodeJS.ProcessEnv;
}): { edge?: string; secret?: string } {
  const env = options.env ?? process.env;
  const edge = options.edge ?? env.EDGEPORT_EDGE;
  if (env.EDGEPORT_SECRET !== undefined) return { edge, secret: env.EDGEPORT_SECRET };

  const files = options.envFile ? [options.envFile] : ['.env.local', '.env'];
  for (const file of files) {
    const values = readEnvFile(file);
    if (edge && !values.EDGEPORT_SECRET) continue;
    if (values.EDGEPORT_EDGE || values.EDGEPORT_SECRET) {
      return { edge: edge ?? values.EDGEPORT_EDGE, secret: values.EDGEPORT_SECRET };
    }
  }
  return { edge };
}
