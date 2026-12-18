// Wildcard edges such as https://*-preview.example.com: each agent fills in
// its own name (by default the git branch), so several branches or sessions
// can preview at once without anyone creating DNS records.

import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { AGENT_PATH, AGENT_SESSION_HEADER } from './protocol';

export interface ResolveOptions {
  /** Name to put in place of `*`. Defaults to the git branch's last segment, then the machine name. */
  label?: string;
  secret?: string;
  /** Pick another name when an agent already serves this one (default true). */
  avoidTaken?: boolean;
  /** This agent's session: a name its own earlier run still holds counts as free. */
  session?: string;
  fetcher?: typeof fetch;
  cwd?: string;
}

export function isWildcardEdge(edge: string): boolean {
  return edge.includes('*');
}

export function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function defaultLabel(cwd?: string): string {
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    // The last segment reads best in a hostname: feat/login -> login.
    if (branch && branch !== 'HEAD') return branch.split('/').pop() || branch;
  } catch {
    // not a git checkout
  }
  return hostname();
}

/** Fills `*` in the edge's first label with `label`, keeping the label within 63 characters. */
export function fillEdge(edge: string, label: string): string {
  const url = new URL(edge.replace('*', '__edgeport__'));
  const [first, ...rest] = url.hostname.split('.');
  const room = 63 - (first!.length - '__edgeport__'.length);
  const name = slug(label).slice(0, Math.max(1, room)).replace(/-+$/, '') || 'preview';
  url.hostname = [first!.replace('__edgeport__', name), ...rest].join('.');
  return url.origin;
}

export async function resolveEdge(edge: string, options: ResolveOptions = {}): Promise<string> {
  let url: URL;
  try {
    url = new URL(edge);
  } catch {
    throw new Error('EDGEPORT_EDGE must be a valid URL');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw new Error('EDGEPORT_EDGE must use HTTPS (HTTP is allowed on loopback) and must not contain credentials');
  }
  if (!isWildcardEdge(url.hostname)) return url.origin;
  const [firstLabel, ...rest] = url.hostname.split('.');
  if (!firstLabel?.includes('*') || url.hostname.split('*').length !== 2 || rest.length === 0) {
    throw new Error('put a single * in the first label of EDGEPORT_EDGE');
  }
  edge = url.origin;
  const fetcher = options.fetcher ?? fetch;
  const label = options.label ?? defaultLabel(options.cwd);
  const first = fillEdge(edge, label);
  if (options.avoidTaken === false || !options.secret) return first;
  for (let n = 1; n <= 9; n++) {
    const candidate = n === 1 ? first : fillEdge(edge, `${slug(label).slice(0, 55)}-${n}`);
    try {
      const headers: Record<string, string> = { authorization: `Bearer ${options.secret}` };
      if (options.session) headers[AGENT_SESSION_HEADER] = options.session;
      const response = await fetcher(new URL(AGENT_PATH, candidate), { headers, redirect: 'manual' });
      const state = (await response.json().catch(() => ({}))) as { agentConnected?: boolean; yours?: boolean };
      if (!state.agentConnected || state.yours) return candidate;
    } catch {
      return candidate;
    }
  }
  throw new Error(`agents already serve ${first} and its -2 to -9 variants: pass --label`);
}
