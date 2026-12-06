// Reads and updates dotenv files without disturbing other lines, so setup
// can hand the secret to the agent's next run without ever printing it.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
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
  file = untrackedEnvPath(file);
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const pending = new Map(Object.entries(values));
  const updated = lines.map((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && Object.hasOwn(values, match[1]!)) {
      const value = values[match[1]!]!;
      pending.delete(match[1]!);
      return `${match[1]}=${value}`;
    }
    return line;
  });
  while (updated.length && updated[updated.length - 1] === '') updated.pop();
  for (const [key, value] of pending) updated.push(`${key}=${value}`);
  const temp = mkdtempSync(path.join(path.dirname(file), '.edgeport-'));
  const next = path.join(temp, 'env');
  try {
    writeFileSync(next, `${updated.join('\n')}\n`, { mode: 0o600 });
    renameSync(next, file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function gitRoot(dir: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return undefined;
  }
}

export function untrackedEnvPath(file: string): string {
  const dir = realpathSync(path.dirname(path.resolve(file)));
  const target = path.join(dir, path.basename(file));
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('the credentials path must be a regular file');
  const root = gitRoot(dir);
  if (root) {
    const tracked = execFileSync('git', ['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', target], { cwd: root });
    if (tracked.length) throw new Error('the credentials file is already tracked by Git');
  }
  return target;
}

/**
 * Makes sure git will not pick the file up. Returns what it did, or null when
 * the file is not inside a git work tree.
 */
export function ensureGitIgnored(file: string): 'already-ignored' | 'added-to-gitignore' | null {
  file = untrackedEnvPath(file);
  const root = gitRoot(path.dirname(file));
  if (!root) return null;
  try {
    execFileSync('git', ['check-ignore', '-q', path.resolve(file)], { cwd: root, stdio: 'ignore' });
    return 'already-ignored';
  } catch {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (/[\r\n]/.test(relative)) throw new Error('the credentials path must not contain a newline');
    const pattern = relative.replace(/[\\*?[\] ]/g, '\\$&');
    const gitignore = path.join(root, '.gitignore');
    const prefix = existsSync(gitignore) && !readFileSync(gitignore, 'utf8').endsWith('\n') ? '\n' : '';
    appendFileSync(gitignore, `${prefix}/${pattern}\n`);
    execFileSync('git', ['check-ignore', '-q', file], { cwd: root, stdio: 'ignore' });
    return 'added-to-gitignore';
  }
}

/** A secret inherited from the environment needs an equally trusted destination. */
export function readEdgeConfig(options: {
  edge?: string;
  envFile?: string;
  env?: NodeJS.ProcessEnv;
  envEdgeTrusted?: boolean;
}): { edge?: string; secret?: string } {
  const env = options.env ?? process.env;
  const edge = options.edge ?? (options.envEdgeTrusted === false ? undefined : env.EDGEPORT_EDGE);
  const secret = env.EDGEPORT_SECRET;
  if (secret !== undefined && (edge || options.envEdgeTrusted !== false)) return { edge, secret };
  const files = options.envFile ? [options.envFile] : ['.env.local', '.env'];
  for (const file of files) {
    const values = readEnvFile(file);
    if (secret !== undefined) {
      if (values.EDGEPORT_SECRET === secret && values.EDGEPORT_EDGE === env.EDGEPORT_EDGE && values.EDGEPORT_EDGE) {
        return { edge: values.EDGEPORT_EDGE, secret };
      }
      continue;
    }
    if (edge && !values.EDGEPORT_SECRET) continue;
    if (values.EDGEPORT_EDGE || values.EDGEPORT_SECRET) {
      return { edge: edge ?? values.EDGEPORT_EDGE, secret: values.EDGEPORT_SECRET };
    }
  }
  return { edge, secret };
}
