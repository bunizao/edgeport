// `edgeport setup`: deploys and configures everything through the Cloudflare
// API, idempotently, so an agent can run it again at any time. It never
// prints the secret: it writes it to a git-ignored dotenv file that the agent
// command reads on its next run.

import { readFile } from 'node:fs/promises';
import { Cloudflare, CloudflareError, isPermissionError, TOKEN_URL } from './cloudflare';
import { ensureGitIgnored, readEnvFile, untrackedEnvPath, writeEnvFile } from './env-file';
import { accessConfig, type AccessConfig } from './access';
import { AGENT_PATH, EDGEPORT_VERSION } from './protocol';

export const COMPATIBILITY_DATE = '2026-11-01';
const MIGRATION_TAG = 'v1';

export interface SetupOptions {
  token: string;
  accountId?: string;
  /** Hostname to serve, e.g. app-preview.example.com. Omit for workers.dev only. */
  host?: string;
  /** Attach with a Worker route instead of a Custom Domain (needed over an existing DNS record, or for wildcards). */
  route?: boolean;
  name: string;
  /** Emails or @domains allowed through Cloudflare Access. Empty: leave Access as it is. */
  access?: string[];
  /** Turn Access verification off on the Worker. */
  noAccess?: boolean;
  firstLoad?: boolean;
  /** Preview panel, tab title prefix and favicon badge (default on). */
  panel?: boolean;
  envFile: string;
  rotateSecret?: boolean;
  dryRun?: boolean;
  workerSource: () => Promise<string>;
  fetcher?: typeof fetch;
  log?: (line: string) => void;
}

export type StepStatus = 'done' | 'unchanged' | 'planned' | 'skipped' | 'failed';

export interface Step {
  step: string;
  status: StepStatus;
  detail?: string;
  /** What the person or agent must do when the step failed. */
  fix?: string;
}

export interface SetupResult {
  ok: boolean;
  version: string;
  worker: string;
  edge?: string;
  workersDev?: string;
  envFile: string;
  access: boolean;
  steps: Step[];
  next: string[];
}

interface Binding {
  type: string;
  name: string;
  text?: string;
  class_name?: string;
}

interface Zone {
  id: string;
  name: string;
}

interface AccessApp {
  id: string;
  name: string;
  domain: string;
  aud: string;
}

export async function setup(options: SetupOptions): Promise<SetupResult> {
  const cf = new Cloudflare({ token: options.token, fetcher: options.fetcher });
  const log = options.log ?? (() => {});
  const steps: Step[] = [];
  const next: string[] = [];
  const record = (step: Step) => {
    steps.push(step);
    log(`${step.status.padEnd(9)} ${step.step}${step.detail ? `: ${step.detail}` : ''}`);
    if (step.fix) log(`          fix: ${step.fix}`);
    return step;
  };
  const host = options.host?.toLowerCase();
  const wildcard = Boolean(host?.includes('*'));
  const result: SetupResult = {
    ok: false,
    version: EDGEPORT_VERSION,
    worker: options.name,
    envFile: options.envFile,
    access: false,
    steps,
    next,
  };

  let secret: string | undefined;
  const failed = (step: string, error: unknown, fix?: string): SetupResult => {
    const permission = error instanceof CloudflareError ? error.permission : undefined;
    let detail = error instanceof Error ? error.message : String(error);
    for (const value of [options.token, secret]) {
      if (value && value.length >= 8) detail = detail.replaceAll(value, '[redacted]');
    }
    record({
      step,
      status: 'failed',
      detail,
      fix: fix ?? (isPermissionError(error) && permission ? `give the API token the "${permission}" permission, or create one with everything: ${TOKEN_URL}` : 'check the reported error, then rerun setup'),
    });
    return result;
  };

  let envFile: string;
  try {
    envFile = untrackedEnvPath(options.envFile);
  } catch (error) {
    return failed('env file', error, 'choose an untracked regular file with --env-path');
  }
  if (host && !validHost(host)) {
    return failed('hostname', new Error('invalid preview hostname'), 'pass a hostname such as dev.example.com or *-dev.example.com');
  }
  if ((options.access?.length || options.noAccess) && (!host || wildcard || (options.noAccess && options.access?.length))) {
    return failed('access', new Error('choose one Access setting and a concrete hostname'), 'pass --host and either --access or --no-access');
  }

  // 1. Account
  let accountId = options.accountId;
  if (!accountId) {
    try {
      const accounts = await cf.get<{ id: string; name: string }[]>('/accounts', 'Account Settings: Read');
      if (accounts.length !== 1) {
        return failed('account', new Error(`token sees ${accounts.length} accounts`), 'set CLOUDFLARE_ACCOUNT_ID');
      }
      accountId = accounts[0]!.id;
    } catch (error) {
      return failed('account', error, 'set CLOUDFLARE_ACCOUNT_ID');
    }
  }
  record({ step: 'account', status: 'unchanged', detail: accountId });
  const a = `/accounts/${accountId}`;

  // 2. Zone (only needed for a hostname)
  let zone: Zone | undefined;
  if (host) {
    const bare = host.replace(/^\*[.-]?/, '').replace(/^[^.]*\*[^.]*\./, '');
    try {
      const labels = bare.split('.');
      for (let i = 0; i < labels.length - 1 && !zone; i++) {
        const candidate = labels.slice(i).join('.');
        const zones = await cf.get<Zone[]>(`/zones?name=${encodeURIComponent(candidate)}`, 'Zone: Read');
        zone = zones[0];
      }
    } catch (error) {
      return failed('zone', error);
    }
    if (!zone) return failed('zone', new Error(`no zone in this account contains ${host}`), 'add the domain to Cloudflare, or use a hostname in one of your zones');
    record({ step: 'zone', status: 'unchanged', detail: zone.name });
  }

  // Preflight host ownership before touching the Worker or any Access app.
  let useRoute = Boolean(options.route || wildcard);
  let attached = false;
  if (host && zone) {
    try {
      const domains = wildcard ? [] : await cf.get<{ hostname: string; service: string }[]>(`${a}/workers/domains?hostname=${encodeURIComponent(host)}`, 'Workers Scripts: Edit');
      const domain = domains.find((item) => item.hostname === host);
      if (domain && domain.service !== options.name) return failed('hostname', new Error(`${host} is already attached to another Worker`));
      attached = Boolean(domain);
      if (!domain) {
        const routes = await cf.get<{ pattern: string; script?: string }[]>(`/zones/${zone.id}/workers/routes`, 'Workers Routes: Edit');
        const existingRoute = routes.find((item) => item.pattern === `${host}/*`);
        if (existingRoute && existingRoute.script !== options.name) return failed('route', new Error(`${host} already has another Worker route`));
        attached = routes.some((item) => item.script === options.name && item.pattern.endsWith('/*') && matchesPattern(item.pattern, host));
        useRoute ||= attached;
        if (!wildcard) {
          const records = await cf.get<{ proxied: boolean }[]>(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(host)}`, 'DNS: Edit');
          if (records.length && !useRoute) {
            return failed('hostname', new Error(`${host} already has DNS records`), 'choose another hostname, or pass --route if edgeport should replace its current traffic');
          }
          if (records.length && !records.some((item) => item.proxied)) {
            return failed('dns', new Error(`${host} has no proxied DNS record`), 'proxy the DNS record before attaching a Worker route');
          }
        }
      }
    } catch (error) {
      return failed(useRoute ? 'route' : 'hostname', error);
    }
  }

  let existing: { id: string; migration_tag?: string } | undefined;
  let currentBindings: Binding[] = [];
  let hasSecret = false;
  try {
    const scripts = await cf.get<{ id: string; migration_tag?: string }[]>(`${a}/workers/scripts`, 'Workers Scripts: Edit');
    existing = scripts.find((script) => script.id === options.name);
    if (existing) {
      const settings = await cf.get<{ bindings?: Binding[] }>(`${a}/workers/scripts/${options.name}/settings`, 'Workers Scripts: Edit');
      currentBindings = settings.bindings ?? [];
      if (!currentBindings.some((binding) => binding.type === 'durable_object_namespace' && binding.name === 'EDGEPORT')) {
        return failed('worker', new Error('an unrelated Worker already uses this name'), 'select a separate Worker with --name');
      }
      const secrets = await cf.get<{ name: string }[]>(`${a}/workers/scripts/${options.name}/secrets`, 'Workers Scripts: Edit');
      hasSecret = secrets.some((binding) => binding.name === 'EDGEPORT_SECRET');
    }
  } catch (error) {
    return failed('worker', error);
  }
  const plain = new Map<string, string>();
  for (const binding of currentBindings) if (binding.type === 'plain_text' && binding.text !== undefined) plain.set(binding.name, binding.text);

  let env: Record<string, string>;
  try {
    env = readEnvFile(envFile);
  } catch (error) {
    return failed('env file', error, 'choose a readable untracked file with --env-path');
  }
  const fromProcess = Boolean(process.env.EDGEPORT_SECRET);
  secret = process.env.EDGEPORT_SECRET || env.EDGEPORT_SECRET;
  if (secret && /[\r\n]/.test(secret)) {
    return failed('secret', new Error('EDGEPORT_SECRET must be a single line'), 'set the correct secret and rerun setup');
  }
  if (hasSecret && !secret && !options.rotateSecret) {
    return failed('secret', new Error('the Worker already has an EDGEPORT_SECRET'), 'provide the existing secret in the environment or select a separate Worker with --name');
  }
  const newSecret = !secret || options.rotateSecret;
  if (newSecret) secret = randomSecret();
  let ignored: ReturnType<typeof ensureGitIgnored> = null;
  let workerSource: string | undefined;
  if (!options.dryRun) {
    try {
      workerSource = await options.workerSource();
    } catch (error) {
      return failed('worker', error, 'build the Worker bundle, then rerun setup');
    }
    try {
      ignored = ensureGitIgnored(envFile);
      if (!hasSecret && newSecret) writeEnvFile(envFile, { EDGEPORT_SECRET: secret! });
    } catch (error) {
      return failed('env file', error, 'choose a writable untracked file with --env-path');
    }
  }

  // Keep legacy Worker-wide Access settings as a fallback for older installations.
  let removeAccessApps: AccessApp[] = [];
  try {
    const accessHosts = new Map<string, AccessConfig | null>(Object.entries(JSON.parse(plain.get('EDGEPORT_ACCESS_HOSTS') ?? '{}')));
    if (host && (options.access?.length || options.noAccess)) {
      const apps = await cf.get<AccessApp[]>(`${a}/access/apps?per_page=1000`, 'Access: Apps and Policies: Edit');
      const domains = new Map([[host, `edgeport ${host}`], [`${host}${AGENT_PATH}`, `edgeport ${host} agent`]]);
      const matching = apps.filter((app) => domains.has(app.domain));
      if (matching.some((app) => domains.get(app.domain) !== app.name)) {
        return failed('access', new Error('the hostname already has an Access application outside edgeport'), 'manage the existing Access app directly or choose another hostname');
      }
      if (options.noAccess) {
        accessHosts.set(host, null);
        removeAccessApps = matching;
      } else {
        const org = await cf.get<{ auth_domain: string }>(`${a}/access/organizations`, 'Access: Organizations, Identity Providers, and Groups: Read');
        const include = options.access!.map((who) => (who.startsWith('@') ? { email_domain: { domain: who.slice(1) } } : { email: { email: who } }));
        const app = await ensureAccessApp(cf, a, apps, {
          name: domains.get(host)!,
          domain: host,
          policies: [{ name: 'edgeport: allowed people', decision: 'allow', include }],
        }, options.dryRun);
        await ensureAccessApp(cf, a, apps, {
          name: domains.get(`${host}${AGENT_PATH}`)!,
          domain: `${host}${AGENT_PATH}`,
          policies: [{ name: 'edgeport: agent uses its secret', decision: 'bypass', include: [{ everyone: {} }] }],
        }, options.dryRun);
        accessHosts.set(host, { teamDomain: org.auth_domain, audiences: [app.aud] });
        record({ step: 'access', status: options.dryRun ? 'planned' : 'done', detail: `allows ${options.access!.join(', ')} on ${host}` });
      }
    } else if (host && !wildcard && !attached && !accessHosts.has(host)) {
      accessHosts.set(host, null);
    }
    if (accessHosts.size) plain.set('EDGEPORT_ACCESS_HOSTS', JSON.stringify(Object.fromEntries(accessHosts)));
    result.access = Boolean(accessConfig(Object.fromEntries(plain), host));
  } catch (error) {
    return failed('access', error);
  }

  if (options.firstLoad === false) plain.set('EDGEPORT_FIRST_LOAD', 'off');
  if (options.firstLoad === true) plain.delete('EDGEPORT_FIRST_LOAD');
  if (options.panel === false) plain.set('EDGEPORT_PANEL', 'off');
  if (options.panel === true) plain.delete('EDGEPORT_PANEL');

  const metadata: Record<string, unknown> = {
    main_module: 'worker.js',
    compatibility_date: COMPATIBILITY_DATE,
    bindings: [
      { type: 'durable_object_namespace', name: 'EDGEPORT', class_name: 'Relay' },
      ...[...plain].map(([name, text]) => ({ type: 'plain_text', name, text })),
      ...(!hasSecret || options.rotateSecret ? [{ type: 'secret_text', name: 'EDGEPORT_SECRET', text: secret }] : []),
    ],
    keep_bindings: ['secret_text'],
    observability: { enabled: true },
  };
  if (existing?.migration_tag !== MIGRATION_TAG) {
    metadata.migrations = { new_tag: MIGRATION_TAG, new_sqlite_classes: ['Relay'] };
  }

  if (options.dryRun) {
    record({ step: 'worker', status: 'planned', detail: `${existing ? 'update' : 'create'} ${options.name}` });
  } else {
    try {
      const form = new FormData();
      form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.set('worker.js', new Blob([workerSource!], { type: 'application/javascript+module' }), 'worker.js');
      await cf.request('PUT', `${a}/workers/scripts/${options.name}`, form, 'Workers Scripts: Edit');
      record({ step: 'worker', status: 'done', detail: `${existing ? 'updated' : 'created'} ${options.name} (edgeport ${EDGEPORT_VERSION})` });
    } catch (error) {
      return failed('worker', error);
    }
  }

  const updatesSecret = !hasSecret || options.rotateSecret;
  record({
    step: 'secret',
    status: options.dryRun ? 'planned' : updatesSecret ? 'done' : 'unchanged',
    detail: hasSecret && options.rotateSecret ? 'rotated the shared Worker secret' : hasSecret ? 'kept the existing Worker secret' : 'configured the Worker secret',
  });

  if (hasSecret && options.rotateSecret && !options.dryRun) {
    try {
      writeEnvFile(envFile, { EDGEPORT_SECRET: secret! });
    } catch (error) {
      return failed('env file', error, 'make the credentials path writable and rerun setup with --rotate-secret');
    }
  }
  if (options.noAccess) {
    try {
      if (!options.dryRun) {
        for (const app of removeAccessApps) await cf.request('DELETE', `${a}/access/apps/${app.id}`, undefined, 'Access: Apps and Policies: Edit');
      }
      record({ step: 'access', status: options.dryRun ? 'planned' : 'done', detail: `turned off Access for ${host}` });
    } catch (error) {
      return failed('access', error);
    }
  }

  // 7. workers.dev
  try {
    const { subdomain } = await cf.get<{ subdomain: string }>(`${a}/workers/subdomain`, 'Workers Scripts: Edit');
    result.workersDev = `https://${options.name}.${subdomain}.workers.dev`;
    if (!options.dryRun) await cf.request('POST', `${a}/workers/scripts/${options.name}/subdomain`, { enabled: true }, 'Workers Scripts: Edit');
    record({ step: 'workers.dev', status: options.dryRun ? 'planned' : 'done', detail: result.workersDev });
  } catch (error) {
    if (!host) return failed('workers.dev', error, 'enable the workers.dev account subdomain or pass --host');
    record({ step: 'workers.dev', status: 'skipped', detail: error instanceof Error ? error.message : String(error) });
  }

  // 8. Hostname
  if (host && zone) {
    try {
      if (useRoute) await ensureRoute(cf, zone, host, options, record);
      else await ensureCustomDomain(cf, a, zone, host, options, record);
    } catch (error) {
      const fix =
        error instanceof CloudflareError && isPermissionError(error)
          ? `give the API token "${error.permission}" on ${zone.name}, or create one with everything: ${TOKEN_URL}`
          : undefined;
      return failed(useRoute ? 'route' : 'custom domain', error, fix);
    }
    result.edge = `https://${host}`;
  } else {
    result.edge = result.workersDev;
  }

  // 9. Env file for the agent
  const edge = result.edge ?? result.workersDev;
  if (options.dryRun) {
    record({ step: 'env file', status: 'planned', detail: `write EDGEPORT_EDGE and EDGEPORT_SECRET to ${options.envFile}` });
  } else {
    const values: Record<string, string> = { EDGEPORT_SECRET: secret! };
    if (edge) values.EDGEPORT_EDGE = edge;
    try {
      writeEnvFile(envFile, values);
    } catch (error) {
      return failed('env file', error, 'choose a writable untracked file with --env-path');
    }
    record({
      step: 'env file',
      status: 'done',
      detail: `${options.envFile} (EDGEPORT_EDGE, EDGEPORT_SECRET)${ignored === 'added-to-gitignore' ? '; added to .gitignore' : ''}`,
    });
  }

  if (host && zone && host.split('.').length > zone.name.split('.').length + 1) {
    const covering = ['*', ...host.split('.').slice(1)].join('.');
    record({
      step: 'certificate',
      status: 'skipped',
      detail: `Universal SSL covers ${zone.name} and *.${zone.name} only, not ${host}`,
      fix: `order an edge certificate for ${covering} (SSL/TLS > Edge Certificates > Order; needs Advanced Certificate Manager), or use a one-level name such as ${host.split('.')[0]}-${host.split('.').slice(1).join('-').replace(`-${zone.name.replace(/\./g, '-')}`, '')}.${zone.name}`,
    });
  }
  if (wildcard) next.push(`each agent picks its own name: npx @bunizao/edgeport <port> serves https://${host!.replace('*', '<git branch>')} (or pass --label)`);
  next.push('start your dev server, then: npx @bunizao/edgeport <port>');
  next.push('check everything with: npx @bunizao/edgeport doctor');
  result.ok = true;
  return result;
}

async function ensureAccessApp(
  cf: Cloudflare,
  a: string,
  apps: AccessApp[],
  wanted: { name: string; domain: string; policies: unknown[] },
  dryRun?: boolean,
): Promise<AccessApp> {
  const found = apps.find((app) => app.domain === wanted.domain);
  const body = { ...wanted, type: 'self_hosted', session_duration: '24h', app_launcher_visible: false };
  if (dryRun) return found ?? { id: 'planned', name: wanted.name, domain: wanted.domain, aud: 'planned' };
  if (found) return cf.request<AccessApp>('PUT', `${a}/access/apps/${found.id}`, body, 'Access: Apps and Policies: Edit');
  return cf.request<AccessApp>('POST', `${a}/access/apps`, body, 'Access: Apps and Policies: Edit');
}

async function ensureCustomDomain(
  cf: Cloudflare,
  a: string,
  zone: Zone,
  host: string,
  options: SetupOptions,
  record: (step: Step) => Step,
): Promise<void> {
  const domains = await cf.get<{ hostname: string; service: string }[]>(`${a}/workers/domains?hostname=${encodeURIComponent(host)}`, 'Workers Scripts: Edit');
  const current = domains.find((d) => d.hostname === host);
  if (current?.service === options.name) {
    record({ step: 'custom domain', status: 'unchanged', detail: host });
    return;
  }
  if (current) throw new Error(`${host} is already the Custom Domain of Worker "${current.service}"`);
  if (options.dryRun) {
    record({ step: 'custom domain', status: 'planned', detail: host });
    return;
  }
  try {
    await cf.request('PUT', `${a}/workers/domains`, { environment: 'production', hostname: host, service: options.name, zone_id: zone.id }, 'Workers Routes: Edit (zone) and DNS: Edit (zone)');
  } catch (error) {
    if (error instanceof CloudflareError && /dns record|already exists|conflict/i.test(error.message)) {
      throw new CloudflareError(`${error.message}. ${host} already has a DNS record; run setup again with --route to put the Worker in front of it`, error.status, error.codes);
    }
    throw error;
  }
  record({ step: 'custom domain', status: 'done', detail: `${host} (certificate can take a minute)` });
}

async function ensureRoute(cf: Cloudflare, zone: Zone, host: string, options: SetupOptions, record: (step: Step) => Step): Promise<void> {
  const z = `/zones/${zone.id}`;
  const pattern = `${host}/*`;
  const routes = await cf.get<{ id: string; pattern: string; script?: string }[]>(`${z}/workers/routes`, 'Workers Routes: Edit');
  const covering = routes.find((r) => r.pattern === pattern || (r.script === options.name && r.pattern.endsWith('/*') && matchesPattern(r.pattern, host)));
  if (covering && covering.script === options.name) {
    record({ step: 'route', status: 'unchanged', detail: covering.pattern });
  } else if (covering) {
    throw new Error(`route ${covering.pattern} already points at "${covering.script ?? '(none)'}"`);
  } else if (options.dryRun) {
    record({ step: 'route', status: 'planned', detail: pattern });
  } else {
    await cf.request('POST', `${z}/workers/routes`, { pattern, script: options.name }, 'Workers Routes: Edit');
    record({ step: 'route', status: 'done', detail: pattern });
  }

  if (host.includes('*')) return ensureWildcardDns(cf, zone, host, options, record);
  const records = await cf.get<{ id: string; type: string; proxied: boolean }[]>(`${z}/dns_records?name=${encodeURIComponent(host)}`, 'DNS: Edit');
  const proxied = records.find((r) => r.proxied);
  if (proxied) {
    record({ step: 'dns', status: 'unchanged', detail: `${host} (${proxied.type}, proxied)` });
  } else if (records.length) {
    throw new Error(`${host} has DNS records but none is proxied (orange cloud); a route only works on proxied records`);
  } else if (options.dryRun) {
    record({ step: 'dns', status: 'planned', detail: `${host} AAAA 100:: proxied` });
  } else {
    await cf.request('POST', `${z}/dns_records`, { type: 'AAAA', name: host, content: '100::', proxied: true, comment: 'edgeport' }, 'DNS: Edit');
    record({ step: 'dns', status: 'done', detail: `${host} AAAA 100:: proxied` });
  }
}

// A wildcard route needs every name under it to resolve to Cloudflare: one
// proxied wildcard record does that, so agents can pick names on their own.
async function ensureWildcardDns(cf: Cloudflare, zone: Zone, host: string, options: SetupOptions, record: (step: Step) => Step): Promise<void> {
  const [first, ...rest] = host.split('.');
  if (!first!.includes('*') || rest.some((label) => label.includes('*'))) {
    throw new Error(`put the * in the first label of --host, e.g. *-preview.${zone.name}`);
  }
  const name = ['*', ...rest].join('.');
  const records = await cf.get<{ id: string; type: string; proxied: boolean; content: string }[]>(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(name)}`, 'DNS: Edit');
  const proxied = records.find((r) => r.proxied);
  if (proxied) {
    record({ step: 'dns', status: 'unchanged', detail: `${name} (${proxied.type}, proxied)` });
  } else if (records.length) {
    throw new Error(`${name} has DNS records but none is proxied (orange cloud); proxy it, or add a proxied record for each name`);
  } else if (options.dryRun) {
    record({ step: 'dns', status: 'planned', detail: `${name} AAAA 100:: proxied` });
  } else {
    await cf.request('POST', `/zones/${zone.id}/dns_records`, { type: 'AAAA', name, content: '100::', proxied: true, comment: 'edgeport: names for agents' }, 'DNS: Edit');
    record({ step: 'dns', status: 'done', detail: `${name} AAAA 100:: proxied (names without their own record reach Cloudflare)` });
  }
}

function validHost(host: string): boolean {
  if (host.length > 253) return false;
  const labels = host.split('.');
  if (labels.length < 2 || host.split('*').length > 2) return false;
  return labels.every((label, index) => {
    const value = index === 0 ? label.replace('*', 'x') : label;
    return value.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value);
  });
}

export function matchesPattern(pattern: string, host: string): boolean {
  const hostPart = pattern.split('/')[0]!;
  const regex = new RegExp(`^${hostPart.split('*').map(escapeRegex).join('.*')}$`);
  return regex.test(host);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function randomSecret(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

export async function bundledWorker(): Promise<string> {
  try {
    return await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  } catch {
    throw new Error('dist/worker.js is missing: run `bun run build` first (the published package includes it)');
  }
}
