// `edgeport setup`: deploys and configures everything through the Cloudflare
// API, idempotently, so an agent can run it again at any time. It never
// prints the secret: it writes it to a git-ignored dotenv file that the agent
// command reads on its next run.

import { readFile } from 'node:fs/promises';
import { Cloudflare, CloudflareError, isPermissionError, TOKEN_URL } from './cloudflare';
import { ensureGitIgnored, readEnvFile, writeEnvFile } from './env-file';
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

  const failed = (step: string, error: unknown, fix?: string): SetupResult => {
    const permission = error instanceof CloudflareError ? error.permission : undefined;
    record({
      step,
      status: 'failed',
      detail: error instanceof Error ? error.message : String(error),
      fix: fix ?? (isPermissionError(error) && permission ? `give the API token the "${permission}" permission, or create one with everything: ${TOKEN_URL}` : undefined),
    });
    return result;
  };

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

  // 3. Secret: reuse EDGEPORT_SECRET from the environment or the env file
  // unless asked to rotate, so every machine that has it keeps working.
  const env = readEnvFile(options.envFile);
  const fromProcess = Boolean(process.env.EDGEPORT_SECRET);
  let secret = process.env.EDGEPORT_SECRET || env.EDGEPORT_SECRET;
  const newSecret = !secret || options.rotateSecret;
  if (newSecret) secret = randomSecret();

  // 4. Access (before the upload, so its variables go up with the script)
  let accessVars: Record<string, string> | undefined;
  if (options.noAccess) {
    accessVars = { EDGEPORT_ACCESS_TEAM_DOMAIN: '', EDGEPORT_ACCESS_AUD: '' };
    record({ step: 'access', status: options.dryRun ? 'planned' : 'done', detail: 'verification turned off' });
  } else if (options.access?.length) {
    if (!host || wildcard) return failed('access', new Error('--access needs a concrete --host'));
    try {
      const org = await cf.get<{ auth_domain: string }>(`${a}/access/organizations`, 'Access: Organizations, Identity Providers, and Groups: Read');
      const apps = await cf.get<AccessApp[]>(`${a}/access/apps?per_page=1000`, 'Access: Apps and Policies: Edit');
      const include = options.access.map((who) => (who.startsWith('@') ? { email_domain: { domain: who.slice(1) } } : { email: { email: who } }));
      const app = await ensureAccessApp(cf, a, apps, {
        name: `edgeport ${host}`,
        domain: host,
        policies: [{ name: 'edgeport: allowed people', decision: 'allow', include }],
      }, options.dryRun);
      await ensureAccessApp(cf, a, apps, {
        name: `edgeport ${host} agent`,
        domain: `${host}${AGENT_PATH}`,
        policies: [{ name: 'edgeport: agent uses its secret', decision: 'bypass', include: [{ everyone: {} }] }],
      }, options.dryRun);
      accessVars = { EDGEPORT_ACCESS_TEAM_DOMAIN: org.auth_domain, EDGEPORT_ACCESS_AUD: app.aud };
      result.access = true;
      record({ step: 'access', status: options.dryRun ? 'planned' : 'done', detail: `${org.auth_domain}, allows ${options.access.join(', ')}` });
    } catch (error) {
      return failed('access', error);
    }
  }

  // 5. Worker script
  let existing: { id: string; migration_tag?: string } | undefined;
  let currentBindings: Binding[] = [];
  try {
    const scripts = await cf.get<{ id: string; migration_tag?: string }[]>(`${a}/workers/scripts`, 'Workers Scripts: Edit');
    existing = scripts.find((s) => s.id === options.name);
    if (existing) {
      const settings = await cf.get<{ bindings?: Binding[] }>(`${a}/workers/scripts/${options.name}/settings`, 'Workers Scripts: Edit');
      currentBindings = settings.bindings ?? [];
    }
  } catch (error) {
    return failed('worker', error);
  }

  const plain = new Map<string, string>();
  for (const binding of currentBindings) if (binding.type === 'plain_text' && binding.text !== undefined) plain.set(binding.name, binding.text);
  for (const [key, value] of Object.entries(accessVars ?? {})) {
    if (value) plain.set(key, value);
    else plain.delete(key);
  }
  if (options.firstLoad === false) plain.set('EDGEPORT_FIRST_LOAD', 'off');
  if (options.firstLoad === true) plain.delete('EDGEPORT_FIRST_LOAD');
  if (options.panel === false) plain.set('EDGEPORT_PANEL', 'off');
  if (options.panel === true) plain.delete('EDGEPORT_PANEL');
  if (!accessVars) result.access = Boolean(plain.get('EDGEPORT_ACCESS_TEAM_DOMAIN') && plain.get('EDGEPORT_ACCESS_AUD'));

  const metadata: Record<string, unknown> = {
    main_module: 'worker.js',
    compatibility_date: COMPATIBILITY_DATE,
    bindings: [
      { type: 'durable_object_namespace', name: 'EDGEPORT', class_name: 'Relay' },
      ...[...plain].map(([name, text]) => ({ type: 'plain_text', name, text })),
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
      form.set('worker.js', new Blob([await options.workerSource()], { type: 'application/javascript+module' }), 'worker.js');
      await cf.request('PUT', `${a}/workers/scripts/${options.name}`, form, 'Workers Scripts: Edit');
      record({ step: 'worker', status: 'done', detail: `${existing ? 'updated' : 'created'} ${options.name} (edgeport ${EDGEPORT_VERSION})` });
    } catch (error) {
      return failed('worker', error);
    }
  }

  // 6. Secret on the Worker
  if (options.dryRun) {
    record({ step: 'secret', status: 'planned', detail: newSecret ? 'generate a new secret' : `reuse EDGEPORT_SECRET from ${fromProcess ? 'the environment' : options.envFile}` });
  } else {
    try {
      await cf.request('PUT', `${a}/workers/scripts/${options.name}/secrets`, { name: 'EDGEPORT_SECRET', text: secret, type: 'secret_text' }, 'Workers Scripts: Edit');
      record({ step: 'secret', status: 'done', detail: newSecret ? 'generated a new secret' : `kept EDGEPORT_SECRET from ${fromProcess ? 'the environment' : options.envFile}` });
    } catch (error) {
      return failed('secret', error);
    }
  }

  // 7. workers.dev
  try {
    const { subdomain } = await cf.get<{ subdomain: string }>(`${a}/workers/subdomain`, 'Workers Scripts: Edit');
    result.workersDev = `https://${options.name}.${subdomain}.workers.dev`;
    if (!options.dryRun) await cf.request('POST', `${a}/workers/scripts/${options.name}/subdomain`, { enabled: true }, 'Workers Scripts: Edit');
    record({ step: 'workers.dev', status: options.dryRun ? 'planned' : 'done', detail: result.workersDev });
  } catch (error) {
    record({ step: 'workers.dev', status: 'skipped', detail: error instanceof Error ? error.message : String(error) });
  }

  // 8. Hostname
  if (host && zone) {
    try {
      // A wildcard route set up earlier (e.g. *-preview.example.com) already
      // covers this host: then it only needs its DNS record.
      let useRoute = Boolean(options.route || wildcard);
      if (!useRoute) {
        const routes = await cf
          .get<{ pattern: string; script?: string }[]>(`/zones/${zone.id}/workers/routes`, 'Workers Routes: Edit')
          .catch(() => []);
        useRoute = routes.some((r) => r.script === options.name && matchesPattern(r.pattern, host));
      }
      // A hostname that already has its own DNS record (a tunnel, an old
      // server) can't become a Custom Domain: put a route in front of it.
      if (!useRoute) {
        const domains = await cf
          .get<{ hostname: string; service: string }[]>(`${a}/workers/domains?hostname=${encodeURIComponent(host)}`, 'Workers Scripts: Edit')
          .catch(() => []);
        if (!domains.some((d) => d.hostname === host)) {
          const records = await cf
            .get<{ type: string; proxied: boolean }[]>(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(host)}`, 'DNS: Edit')
            .catch((error) => {
              record({ step: 'hostname', status: 'skipped', detail: `could not read DNS records for ${host} (${error instanceof Error ? error.message : error}); assuming it has none`, fix: 'give the API token "DNS: Edit" so setup can choose between a Custom Domain and a route' });
              return [];
            });
          if (records.length) {
            useRoute = true;
            record({ step: 'hostname', status: 'unchanged', detail: `${host} already has a ${records[0]!.type} record, so edgeport uses a Worker route in front of it` });
          }
        }
      }
      if (useRoute) await ensureRoute(cf, zone, host, options, record);
      else await ensureCustomDomain(cf, a, zone, host, options, record);
    } catch (error) {
      const fix =
        error instanceof CloudflareError && isPermissionError(error)
          ? `give the API token "${error.permission}" on ${zone.name}, or create one with everything: ${TOKEN_URL}`
          : undefined;
      return failed(options.route || wildcard ? 'route' : 'custom domain', error, fix);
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
    writeEnvFile(options.envFile, values);
    const ignored = ensureGitIgnored(options.envFile);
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
  const covering = routes.find((r) => r.pattern === pattern || (r.script === options.name && matchesPattern(r.pattern, host)));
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
