// Collects what the preview panel shows about this checkout: branch, last
// commit, and the branch's pull request with its checks (through `gh`, or
// GITHUB_TOKEN when gh is missing). Everything is best-effort.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentInfo } from './protocol';

const run = promisify(execFile);

async function sh(cmd: string, args: string[], cwd?: string): Promise<string | undefined> {
  try {
    const { stdout } = await run(cmd, args, { cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

export function repoFromRemote(remote: string | undefined): string | undefined {
  const match = remote?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/);
  return match?.[1];
}

async function github(path: string, cwd?: string): Promise<unknown> {
  const viaGh = await sh('gh', ['api', path], cwd);
  if (viaGh) return JSON.parse(viaGh);
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!token) return undefined;
  const response = await fetch(`https://api.github.com/${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
  return response.ok ? response.json() : undefined;
}

export async function collectInfo(label: string | undefined, cwd?: string): Promise<AgentInfo> {
  const info: AgentInfo = { label };
  const branch = await sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (!branch) return info;
  info.branch = branch;
  const log = await sh('git', ['log', '-1', '--format=%H%x00%s%x00%cI'], cwd);
  if (log) {
    const [sha, subject, at] = log.split('\0');
    const dirty = Boolean(await sh('git', ['status', '--porcelain', '--untracked-files=no'], cwd));
    info.commit = { sha: sha!, subject: subject ?? '', at, dirty };
  }
  info.repo = repoFromRemote(await sh('git', ['remote', 'get-url', 'origin'], cwd));
  if (!info.repo || branch === 'HEAD') return info;

  try {
    const [owner] = info.repo.split('/');
    const pulls = (await github(`repos/${info.repo}/pulls?head=${owner}:${encodeURIComponent(branch)}&state=all&per_page=1`, cwd)) as
      | { number: number; title: string; html_url: string; state: string; draft?: boolean; merged_at?: string | null }[]
      | undefined;
    const pr = pulls?.[0];
    if (pr) info.pr = { number: pr.number, title: pr.title, url: pr.html_url, state: pr.merged_at ? 'merged' : pr.state, draft: pr.draft };
    if (info.commit) {
      const runs = (await github(`repos/${info.repo}/commits/${info.commit.sha}/check-runs?per_page=50`, cwd)) as
        | { check_runs: { name: string; status: string; conclusion: string | null; html_url?: string }[] }
        | undefined;
      if (runs) info.checks = runs.check_runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url }));
    }
  } catch {
    // GitHub is optional
  }
  return info;
}
