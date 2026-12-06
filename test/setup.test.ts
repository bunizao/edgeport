import { beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pkg from '../package.json';
import { doctor } from '../src/doctor';
import { readEdgeConfig, readEnvFile } from '../src/env-file';
import { EDGEPORT_VERSION, PROTOCOL_VERSION } from '../src/protocol';
import { fillEdge, resolveEdge, slug } from '../src/name';
import { matchesPattern, setup, type SetupOptions } from '../src/setup';

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

/** A tiny fake of the Cloudflare API: just enough state for setup's calls. */
function fakeCloudflare(opts: { routesForbidden?: boolean; scriptExists?: boolean } = {}) {
  const calls: Call[] = [];
  const state = {
    script: opts.scriptExists ? { id: 'edgeport', migration_tag: 'v1' } : undefined as { id: string; migration_tag?: string } | undefined,
    bindings: [] as unknown[],
    secret: undefined as string | undefined,
    domains: [] as { hostname: string; service: string }[],
    routes: [] as { id: string; pattern: string; script: string }[],
    dns: [] as { id: string; type: string; proxied: boolean; name: string }[],
    apps: [] as { id: string; name: string; domain: string; aud: string }[],
  };
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  const denied = () => Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }, { status: 403 });

  const fetcher = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const p = url.pathname.replace('/client/v4', '') + url.search;
    const method = init.method ?? 'GET';
    let body: unknown = init.body;
    if (typeof body === 'string') body = JSON.parse(body);
    if (body instanceof FormData) body = JSON.parse(await (body.get('metadata') as Blob).text());
    calls.push({ method, path: p, body });
    const A = '/accounts/acc';
    if (method === 'GET' && p.startsWith('/zones?name=')) return ok(p.includes('example.com') && !p.includes('preview') ? [{ id: 'z1', name: 'example.com' }] : []);
    if (method === 'GET' && p === `${A}/workers/scripts`) return ok(state.script ? [state.script] : []);
    if (method === 'GET' && p === `${A}/workers/scripts/edgeport/settings`) return ok({ bindings: state.bindings });
    if (method === 'GET' && p === `${A}/workers/scripts/edgeport/secrets`) return ok(state.secret ? [{ name: 'EDGEPORT_SECRET' }] : []);
    if (method === 'PUT' && p === `${A}/workers/scripts/edgeport`) {
      const meta = body as { bindings: { type: string; text?: string }[]; migrations?: { new_tag: string } };
      state.script = { id: 'edgeport', migration_tag: meta.migrations?.new_tag ?? state.script?.migration_tag };
      const secret = meta.bindings.find((binding) => binding.type === 'secret_text');
      if (secret) state.secret = secret.text;
      state.bindings = meta.bindings.filter((binding) => binding.type !== 'secret_text');
      return ok({ id: 'edgeport' });
    }
    if (method === 'GET' && p === `${A}/workers/subdomain`) return ok({ subdomain: 'me' });
    if (method === 'POST' && p === `${A}/workers/scripts/edgeport/subdomain`) return ok({ enabled: true });
    if (method === 'GET' && p.startsWith(`${A}/workers/domains`)) return ok(state.domains);
    if (method === 'PUT' && p === `${A}/workers/domains`) {
      const b = body as { hostname: string; service: string };
      state.domains.push({ hostname: b.hostname, service: b.service });
      return ok(b);
    }
    if (p.startsWith('/zones/z1/workers/routes')) {
      if (opts.routesForbidden) return denied();
      if (method === 'GET') return ok(state.routes);
      const b = body as { pattern: string; script: string };
      state.routes.push({ id: `r${state.routes.length}`, ...b });
      return ok({ id: 'r' });
    }
    if (p.startsWith('/zones/z1/dns_records')) {
      if (method === 'GET') return ok(state.dns.filter((r) => p.includes(encodeURIComponent(r.name))));
      const b = body as { type: string; name: string; proxied: boolean };
      state.dns.push({ id: 'd', ...b });
      return ok({ id: 'd' });
    }
    if (method === 'GET' && p === `${A}/access/organizations`) return ok({ auth_domain: 'team.cloudflareaccess.com' });
    if (method === 'GET' && p.startsWith(`${A}/access/apps`)) return ok(state.apps);
    if (method === 'POST' && p === `${A}/access/apps`) {
      const b = body as { name: string; domain: string };
      const app = { id: `app${state.apps.length}`, name: b.name, domain: b.domain, aud: `aud-${state.apps.length}` };
      state.apps.push(app);
      return ok(app);
    }
    if (method === 'PUT' && p.startsWith(`${A}/access/apps/`)) return ok(state.apps.find((a) => p.endsWith(a.id)));
    if (method === 'DELETE' && p.startsWith(`${A}/access/apps/`)) {
      state.apps = state.apps.filter((app) => !p.endsWith(app.id));
      return ok({});
    }
    return Response.json({ success: false, errors: [{ code: 7003, message: `unexpected ${method} ${p}` }], result: null }, { status: 404 });
  }) as unknown as typeof fetch;
  return { fetcher, calls, state };
}

let dir: string;
let envFile: string;
const base = (fetcher: typeof fetch, extra: Partial<SetupOptions> = {}): SetupOptions => ({
  token: 't',
  accountId: 'acc',
  name: 'edgeport',
  envFile,
  workerSource: async () => 'export default {}',
  fetcher,
  ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'edgeport-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  envFile = path.join(dir, '.env.local');
});

describe('setup', () => {
  test('creates everything, then a second run changes nothing it does not need to', async () => {
    const cf = fakeCloudflare();
    const first = await setup(base(cf.fetcher, { host: 'app-preview.example.com' }));
    expect(first.ok).toBe(true);
    expect(first.edge).toBe('https://app-preview.example.com');
    const upload = cf.calls.find((c) => c.method === 'PUT' && c.path === '/accounts/acc/workers/scripts/edgeport')!;
    expect((upload.body as { migrations?: unknown }).migrations).toEqual({ new_tag: 'v1', new_sqlite_classes: ['Relay'] });
    expect(cf.state.domains).toEqual([{ hostname: 'app-preview.example.com', service: 'edgeport' }]);

    const env = readEnvFile(envFile);
    expect(env.EDGEPORT_EDGE).toBe('https://app-preview.example.com');
    expect(env.EDGEPORT_SECRET).toBe(cf.state.secret!);
    expect(readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('.env.local');
    expect(JSON.stringify(first)).not.toContain(env.EDGEPORT_SECRET!);

    cf.calls.length = 0;
    const second = await setup(base(cf.fetcher, { host: 'app-preview.example.com' }));
    expect(second.ok).toBe(true);
    const reupload = cf.calls.find((c) => c.method === 'PUT' && c.path === '/accounts/acc/workers/scripts/edgeport')!;
    expect((reupload.body as { migrations?: unknown }).migrations).toBeUndefined();
    expect(second.steps.find((s) => s.step === 'custom domain')?.status).toBe('unchanged');
    expect(readEnvFile(envFile).EDGEPORT_SECRET).toBe(env.EDGEPORT_SECRET!);
  });

  test('EDGEPORT_SECRET in the environment is reused instead of rotated', async () => {
    const cf = fakeCloudflare();
    process.env.EDGEPORT_SECRET = 'from-env';
    try {
      const result = await setup(base(cf.fetcher, { host: 'app-preview.example.com' }));
      expect(result.ok).toBe(true);
      expect(cf.state.secret).toBe('from-env');
      expect(readEnvFile(envFile).EDGEPORT_SECRET).toBe('from-env');
    } finally {
      delete process.env.EDGEPORT_SECRET;
    }
  });

  test('a second project preserves the shared secret and the first Access app', async () => {
    const cf = fakeCloudflare();
    const a = 'a-preview.example.com';
    const b = 'b-preview.example.com';
    expect((await setup(base(cf.fetcher, { host: a, access: ['a@example.com'] }))).ok).toBe(true);
    const secret = cf.state.secret!;
    const secondFile = path.join(dir, 'b.env');
    cf.calls.length = 0;
    const missing = await setup(base(cf.fetcher, { host: b, access: ['b@example.com'], envFile: secondFile }));
    expect(missing.steps.at(-1)?.step).toBe('secret');
    expect(cf.calls.every((call) => call.method === 'GET')).toBe(true);
    writeFileSync(secondFile, `EDGEPORT_SECRET=${secret}\n`);
    expect((await setup(base(cf.fetcher, { host: b, access: ['b@example.com'], envFile: secondFile }))).ok).toBe(true);
    expect(cf.state.secret === secret).toBe(true);
    expect(cf.state.domains.map((domain) => domain.hostname)).toEqual([a, b]);
    const hosts = () => JSON.parse((cf.state.bindings.find((binding) => (binding as { name?: string }).name === 'EDGEPORT_ACCESS_HOSTS') as { text: string }).text);
    expect(hosts()[a].audiences).toEqual(['aud-0']);
    expect(hosts()[b].audiences).toEqual(['aud-2']);
    expect((await setup(base(cf.fetcher, { host: b, noAccess: true, envFile: secondFile }))).ok).toBe(true);
    expect(hosts()[a].audiences).toEqual(['aud-0']);
    expect(hosts()[b]).toBeNull();
    expect(cf.state.apps.map((app) => app.domain)).toEqual([a, `${a}/_edgeport/connect`]);
  });

  test('tracked dotenv is rejected before any API calls', async () => {
    const cf = fakeCloudflare();
    writeFileSync(envFile, 'APP_CONFIG=original\n');
    execFileSync('git', ['add', '.env.local'], { cwd: dir });
    const result = await setup(base(cf.fetcher));
    expect(result.ok).toBe(false);
    expect(result.steps.at(-1)?.fix).toContain('--env-path');
    expect(readFileSync(envFile, 'utf8')).toBe('APP_CONFIG=original\n');
    expect(cf.calls).toHaveLength(0);
  });

  test('wildcard route, then a concrete host under it gets a DNS record instead of a Custom Domain', async () => {
    const cf = fakeCloudflare();
    const wild = await setup(base(cf.fetcher, { host: '*-preview.example.com' }));
    expect(wild.ok).toBe(true);
    expect(cf.state.routes).toEqual([{ id: 'r0', pattern: '*-preview.example.com/*', script: 'edgeport' }]);
    expect(wild.edge).toBe('https://*-preview.example.com');
    expect(readEnvFile(envFile).EDGEPORT_EDGE).toBe('https://*-preview.example.com');
    expect(cf.state.dns).toEqual([{ id: 'd', type: 'AAAA', name: '*.example.com', content: '100::', proxied: true, comment: 'edgeport: names for agents' } as never]);
    cf.state.dns.length = 0;
    const one = await setup(base(cf.fetcher, { host: 'blog-preview.example.com' }));
    expect(one.ok).toBe(true);
    expect(cf.state.domains).toEqual([]);
    expect(cf.state.dns).toEqual([{ id: 'd', type: 'AAAA', name: 'blog-preview.example.com', content: '100::', proxied: true, comment: 'edgeport' } as never]);
  });

  test('existing DNS records require an explicit route before taking traffic', async () => {
    const cf = fakeCloudflare();
    cf.state.dns.push({ id: 'old', type: 'CNAME', proxied: true, name: 'app-preview.example.com' });
    const refused = await setup(base(cf.fetcher, { host: 'app-preview.example.com' }));
    expect(refused.ok).toBe(false);
    expect(refused.steps.at(-1)?.fix).toContain('--route');
    expect(cf.calls.every((call) => call.method === 'GET')).toBe(true);
    const result = await setup(base(cf.fetcher, { host: 'app-preview.example.com', route: true }));
    expect(result.ok).toBe(true);
    expect(cf.state.domains).toEqual([]);
    expect(cf.state.routes).toEqual([{ id: 'r0', pattern: 'app-preview.example.com/*', script: 'edgeport' }]);
    expect(cf.state.dns).toHaveLength(1);
  });

  test('a missing token permission stops with the permission to add', async () => {
    const cf = fakeCloudflare({ routesForbidden: true });
    const result = await setup(base(cf.fetcher, { host: 'app-preview.example.com', route: true }));
    expect(result.ok).toBe(false);
    const failed = result.steps.find((s) => s.status === 'failed')!;
    expect(failed.step).toBe('route');
    expect(failed.fix).toContain('Workers Routes: Edit');
  });

  test('--access creates the app and the agent bypass, and sets the Worker variables', async () => {
    const cf = fakeCloudflare();
    const result = await setup(base(cf.fetcher, { host: 'app-preview.example.com', access: ['me@example.com', '@example.org'] }));
    expect(result.ok).toBe(true);
    expect(result.access).toBe(true);
    expect(cf.state.apps.map((a) => a.domain)).toEqual(['app-preview.example.com', 'app-preview.example.com/_edgeport/connect']);
    expect(cf.state.bindings).toContainEqual({
      type: 'plain_text', name: 'EDGEPORT_ACCESS_HOSTS',
      text: JSON.stringify({ 'app-preview.example.com': { teamDomain: 'team.cloudflareaccess.com', audiences: ['aud-0'] } }),
    });
    const policy = (cf.calls.find((c) => c.method === 'POST' && c.path.endsWith('/access/apps'))!.body as { policies: { include: unknown[] }[] }).policies[0]!;
    expect(policy.include).toEqual([{ email: { email: 'me@example.com' } }, { email_domain: { domain: 'example.org' } }]);
  });

  test('--dry-run writes nothing', async () => {
    const cf = fakeCloudflare();
    const result = await setup(base(cf.fetcher, { host: 'app-preview.example.com', dryRun: true }));
    expect(result.ok).toBe(true);
    expect(cf.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(readEnvFile(envFile)).toEqual({});
  });
});

test('an inherited secret is never paired with a dotenv destination', () => {
  writeFileSync(envFile, 'EDGEPORT_EDGE=https://dotenv.example.invalid\nEDGEPORT_SECRET=dotenv-test-value\n');
  const env = { EDGEPORT_SECRET: 'process-test-value' };
  expect(readEdgeConfig({ envFile, env })).toEqual({ secret: 'process-test-value', edge: undefined });
  expect(readEdgeConfig({ envFile, env, edge: 'https://trusted.example.invalid' })).toEqual({
    secret: 'process-test-value', edge: 'https://trusted.example.invalid',
  });
  expect(readEdgeConfig({ envFile, env: {} })).toEqual({
    secret: 'dotenv-test-value', edge: 'https://dotenv.example.invalid',
  });
});

test('Bun dotenv autoload cannot supply an address for another secret', () => {
  const edge = 'https://dotenv.example.invalid';
  writeFileSync(envFile, 'EDGEPORT_EDGE=https://dotenv.example.invalid\nEDGEPORT_SECRET=dotenv-test-value\n');
  const env = { EDGEPORT_EDGE: edge, EDGEPORT_SECRET: 'process-test-value' };
  expect(readEdgeConfig({ envFile, env, envEdgeTrusted: false })).toEqual({ secret: 'process-test-value', edge: undefined });
  expect(readEdgeConfig({ envFile, env: { ...env, EDGEPORT_SECRET: 'dotenv-test-value' }, envEdgeTrusted: false })).toEqual({
    edge, secret: 'dotenv-test-value',
  });
});

test('edge URLs require TLS outside loopback', async () => {
  await expect(resolveEdge('http://preview.example.invalid')).rejects.toThrow('must use HTTPS');
  await expect(resolveEdge('https://user:pass@preview.example.invalid')).rejects.toThrow('must not contain credentials');
  expect(await resolveEdge('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
});

describe('doctor', () => {
  const edge = 'https://app-preview.example.com';
  const make = (handler: (url: string, init: RequestInit) => Response) => (async (u: string, i: RequestInit = {}) => handler(u, i)) as unknown as typeof fetch;

  test('all good', async () => {
    const fetcher = make((url, init) => {
      if (url.endsWith('/_edgeport/connect')) {
        const auth = (init.headers as Record<string, string> | undefined)?.authorization;
        if (!auth) return new Response('expects ws', { status: 426, headers: { 'x-edgeport': EDGEPORT_VERSION } });
        return Response.json({ ok: true, version: EDGEPORT_VERSION, protocol: PROTOCOL_VERSION, agentConnected: true, access: false }, { headers: { 'x-edgeport': EDGEPORT_VERSION } });
      }
      return new Response('ok');
    });
    const result = await doctor({ edge, secret: 's', origin: 'http://127.0.0.1:4321', fetcher });
    expect(result.ok).toBe(true);
  });

  test('Access in front of the agent path is reported with the fix', async () => {
    const fetcher = make(() => new Response(null, { status: 302, headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login' } }));
    const result = await doctor({ edge, secret: 's', fetcher });
    expect(result.ok).toBe(false);
    expect(result.checks.at(-1)!.fix).toContain('Bypass');
  });

  test('a hostname not served by edgeport, and a wrong secret', async () => {
    const notOurs = await doctor({ edge, secret: 's', fetcher: make(() => new Response('hello', { status: 200 })) });
    expect(notOurs.checks.at(-1)!.check).toBe('edge reachable');
    expect(notOurs.ok).toBe(false);
    const wrong = await doctor({
      edge,
      secret: 's',
      fetcher: make((_, init) => ((init.headers as Record<string, string> | undefined)?.authorization ? Response.json({ ok: false }, { status: 401, headers: { 'x-edgeport': '1' } }) : new Response('', { status: 426, headers: { 'x-edgeport': '1' } }))),
    });
    expect(wrong.checks.at(-1)!.check).toBe('secret');
  });

  test('doctor flags an old protocol at the same package version', async () => {
    const fetcher = make((_url, init) => init.headers
      ? Response.json({ ok: true, version: EDGEPORT_VERSION, protocol: PROTOCOL_VERSION - 1, agentConnected: true })
      : new Response(null, { status: 426, headers: { 'x-edgeport': EDGEPORT_VERSION } }));
    const result = await doctor({ edge, secret: 's', fetcher });
    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.check === 'worker version')?.ok).toBe(false);
  });

  test('an offline agent makes doctor fail', async () => {
    const fetcher = make((_url, init) => init.headers
      ? Response.json({ ok: true, version: EDGEPORT_VERSION, protocol: PROTOCOL_VERSION, agentConnected: false })
      : new Response(null, { status: 426, headers: { 'x-edgeport': EDGEPORT_VERSION } }));
    const result = await doctor({ edge, secret: 's', fetcher });
    expect(result.ok).toBe(false);
    expect(result.checks.at(-1)).toMatchObject({ check: 'agent', ok: false });
    expect(result.checks.at(-1)?.fix).toContain('start the dev server');
  });

  test('missing config points at setup', async () => {
    const result = await doctor({});
    expect(result.checks[0]!.fix).toContain('setup');
  });
});

test('route patterns match hostnames', () => {
  expect(matchesPattern('*-preview.example.com/*', 'blog-preview.example.com')).toBe(true);
  expect(matchesPattern('*-preview.example.com/*', 'example.com')).toBe(false);
});

test('the edge reports the package version', () => {
  expect(EDGEPORT_VERSION).toBe(pkg.version);
});

describe('wildcard edges', () => {
  test('fill in a DNS-safe name', () => {
    expect(slug('claude/Project_thread ydltox')).toBe('claude-project-thread-ydltox');
    expect(fillEdge('https://*-preview.example.com', 'feat/login')).toBe('https://feat-login-preview.example.com');
    expect(new URL(fillEdge('https://*-preview.example.com', 'x'.repeat(100))).hostname.split('.')[0]!.length).toBe(63);
    expect(fillEdge('https://*-preview.example.com', '///')).toBe('https://preview-preview.example.com');
  });

  test('a name an agent already serves gets a suffix', async () => {
    const busy = new Set(['https://main-preview.example.com', 'https://main-2-preview.example.com']);
    const fetcher = (async (input: URL) => Response.json({ agentConnected: busy.has(input.origin) })) as unknown as typeof fetch;
    expect(await resolveEdge('https://*-preview.example.com', { label: 'main', secret: 's', fetcher })).toBe('https://main-3-preview.example.com');
    expect(await resolveEdge('https://*-preview.example.com', { label: 'main', secret: 's', fetcher, avoidTaken: false })).toBe('https://main-preview.example.com');
    expect(await resolveEdge('https://dev.example.com', { label: 'main', secret: 's', fetcher })).toBe('https://dev.example.com');
  });
});
