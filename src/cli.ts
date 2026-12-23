#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Agent } from './agent';
import { doctor } from './doctor';
import { readEdgeConfig } from './env-file';
import { AGENT_PATH, EDGEPORT_VERSION } from './protocol';
import { bundledWorker, setup } from './setup';
import { prepareSockets } from './socket';
import { TOKEN_URL } from './cloudflare';
import { defaultLabel, isWildcardEdge, resolveEdge } from './name';
import { loadSession, sessionFile } from './session';

const usage = `edgeport ${EDGEPORT_VERSION}: expose a local dev server at your own Cloudflare hostname
over one outbound WebSocket. Works behind HTTPS proxies and in cloud dev containers.

Usage:
  edgeport setup [--host <hostname>] [options]   deploy and configure everything (idempotent)
  edgeport doctor [--origin <port|url>]          check every link and say how to fix it
  edgeport [run] <port|url> [options]            run the agent next to your dev server
  edgeport say "<message>"                       show a message in the preview panel
  edgeport pair                                  one-time link that lets your browser message the agent
  edgeport inbox [--wait <seconds>]              read (and mark read) messages sent from the panel

setup options:
  --host <hostname>      hostname to serve, e.g. app-preview.example.com; run once per
                         project, all on the same Worker. Omit for workers.dev only.
                         A wildcard such as "*-preview.example.com" lets every agent
                         pick its own name (its git branch) with no further setup.
  --route                attach with a Worker route instead of a Custom Domain
                         (use when the hostname already has a DNS record)
  --access <who,...>     protect it with Cloudflare Access: emails or @domains
  --no-access            turn Access verification off
  --first-load <on|off>  learned preloads and loading hint (default on)
  --panel <on|off>       preview panel, tab title prefix and favicon badge (default on)
  --name <worker>        Worker name (default edgeport)
  --env-path <path>      read or write credentials in this file (default .env.local)
  --rotate-secret        generate a new secret even if the env file has one
  --dry-run              show what would change, change nothing
  needs CLOUDFLARE_API_TOKEN (edgeport setup without it prints a link that creates one),
  and CLOUDFLARE_ACCOUNT_ID when the token sees several accounts

run options:
  --edge <url>           edgeport hostname (env EDGEPORT_EDGE); with a *, such as
                         https://*-preview.example.com, the agent fills in its name
  --label <name>         name for a wildcard edge (default: git branch); taken names
                         get -2, -3, ...
  --host-header <host>   Host header for the dev server, e.g. localhost:4321; without it
                         a dev server that refuses the preview's host gets localhost
  --no-info              don't report git and GitHub status to the panel
  --no-pair              don't print a pairing link on start
  --fallback <url>       https URL the offline page links to while the agent is down,
                         e.g. this branch's last deployed build
  --new-session          forget paired browsers and panel messages from earlier runs
                         (by default a restarted agent keeps them)

common:
  --json                 machine-readable output on stdout; exit code 0 = ok, 1 = failed
  -h, --help, -v, --version

Set both EDGEPORT_EDGE and EDGEPORT_SECRET in the environment or in one dotenv file.
If only the secret is in the environment, pass a trusted --edge.
The secret is never printed.
`;

const argv = process.argv.slice(2);
const command = ['setup', 'doctor', 'run', 'say', 'pair', 'inbox'].includes(argv[0] ?? '') ? argv.shift()! : 'run';

const { values, positionals } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    edge: { type: 'string' },
    'host-header': { type: 'string' },
    host: { type: 'string' },
    route: { type: 'boolean' },
    access: { type: 'string' },
    'no-access': { type: 'boolean' },
    'first-load': { type: 'string' },
    panel: { type: 'string' },
    'no-info': { type: 'boolean' },
    wait: { type: 'string' },
    'no-pair': { type: 'boolean' },
    fallback: { type: 'string' },
    'new-session': { type: 'boolean' },
    name: { type: 'string' },
    'env-path': { type: 'string' },
    label: { type: 'string' },
    'rotate-secret': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    origin: { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
  },
});

if (values.help) {
  process.stdout.write(usage);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(`${EDGEPORT_VERSION}\n`);
  process.exit(0);
}

const json = Boolean(values.json);
const fail = (message: string): never => {
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  else process.stderr.write(`edgeport: ${message}\n\nRun edgeport --help for usage.\n`);
  process.exit(2);
};
// localhost, not 127.0.0.1: Vite and others may listen on ::1 alone, and this tries both.
const toOrigin = (raw: string) => (/^\d+$/.test(raw) ? `http://localhost:${raw}` : raw);

const envFile = values['env-path'] ?? '.env.local';
await prepareSockets();

if (command === 'setup') {
  const token = process.env.CLOUDFLARE_API_TOKEN || fail(`CLOUDFLARE_API_TOKEN is not set. Create one with the right permissions: ${TOKEN_URL}`);
  const firstLoad = values['first-load'] === undefined ? undefined : values['first-load'] !== 'off';
  const result = await setup({
    token,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    host: values.host,
    route: values.route,
    name: values.name ?? 'edgeport',
    access: values.access?.split(',').map((s) => s.trim()).filter(Boolean),
    noAccess: values['no-access'],
    firstLoad,
    panel: values.panel === undefined ? undefined : values.panel !== 'off',
    envFile,
    rotateSecret: values['rotate-secret'],
    dryRun: values['dry-run'],
    workerSource: bundledWorker,
    log: json ? undefined : (line) => process.stdout.write(`${line}\n`),
  });
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    const where = result.edge ? ` at ${result.edge}` : '';
    if (!result.ok) process.stdout.write('\nsetup stopped at the failed step above.\n');
    else if (values['dry-run']) process.stdout.write(`\ndry run: nothing changed. Run again without --dry-run to set up edgeport${where}.\n`);
    else process.stdout.write(`\nedgeport is set up${where}.\n`);
    for (const line of result.next) process.stdout.write(`next: ${line}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

// Bun can merge a project's dotenv into process.env before this script runs.
const envEdgeTrusted = typeof Bun === 'undefined' || process.execArgv.includes('--no-env-file');
const config = readEdgeConfig({ edge: values.edge, envFile: values['env-path'], envEdgeTrusted });

if (command === 'doctor') {
  const result = await doctor({
    edge: config.edge && await resolveEdge(config.edge, { label: values.label, avoidTaken: false }).catch((error: Error) => fail(error.message)),
    secret: config.secret,
    origin: values.origin ? toOrigin(values.origin) : positionals[0] ? toOrigin(positionals[0]) : undefined,
  });
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    for (const c of result.checks) {
      process.stdout.write(`${c.ok ? 'ok  ' : 'FAIL'} ${c.check}: ${c.detail}\n`);
      if (!c.ok && c.fix) process.stdout.write(`     fix: ${c.fix}\n`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}

if (command === 'say' || command === 'pair' || command === 'inbox') {
  const template = config.edge || fail('no edge: pass --edge, set EDGEPORT_EDGE, or run edgeport setup');
  const secret = config.secret || fail('EDGEPORT_SECRET is not set');
  const target = await resolveEdge(template, { label: values.label, avoidTaken: false }).catch((error: Error) => fail(error.message));
  let payload: object;
  if (command === 'say') payload = { say: positionals.join(' ').trim() || fail('nothing to say: edgeport say "<message>"') };
  else if (command === 'pair') payload = { pair: true };
  else payload = { inbox: { wait: Number(values.wait ?? 0) } };
  const response = await fetch(new URL(AGENT_PATH, target), {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch((error: Error) => fail(`${target}: ${error.message}`));
  const result = (await response.json().catch(() => ({}))) as { ok?: boolean; url?: string; messages?: { text: string; at: string; from: string; context?: { page?: string; viewport?: string; element?: { selector: string; text?: string; html?: string }; errors?: string[] } }[]; error?: string };
  const ok = response.ok && result.ok !== false;
  if (json) process.stdout.write(`${JSON.stringify({ ...result, ok, edge: target })}\n`);
  else if (!ok) process.stderr.write(`edgeport: ${target} answered ${response.status}${result.error ? `: ${result.error}` : ''}\n`);
  else if (command === 'pair') process.stdout.write(`Open this once, within 10 minutes, in the browser you want to message the agent from:\n${result.url}\n`);
  else if (command === 'inbox')
    for (const m of result.messages ?? []) {
      const c = m.context;
      process.stdout.write(`[${m.at}] ${m.from}${c?.page ? ` on ${c.page}` : ''}${c?.viewport ? ` (${c.viewport})` : ''}: ${m.text}\n`);
      if (c?.element) process.stdout.write(`  element: ${c.element.selector}${c.element.text ? ` "${c.element.text}"` : ''}\n${c.element.html ? `  html: ${c.element.html}\n` : ''}`);
      for (const e of c?.errors ?? []) process.stdout.write(`  error: ${e}\n`);
    }
  process.exit(ok ? 0 : 1);
}

const rawOrigin = positionals[0] ?? fail('missing <port|url> of your dev server');
const origin = toOrigin(rawOrigin);
const edgeTemplate = config.edge || fail('no edge: pass --edge, set EDGEPORT_EDGE, or run edgeport setup');
const secret = config.secret || fail('EDGEPORT_SECRET is not set: run edgeport setup, or set it in .env.local');
const label = values.label ?? defaultLabel();
let fallback: string | undefined;
if (values.fallback) {
  const url = URL.canParse(values.fallback) ? new URL(values.fallback) : undefined;
  if (url?.protocol !== 'https:' || url.username || url.password) fail('--fallback must be an https URL without credentials');
  fallback = url!.href;
}
const saved = loadSession(sessionFile({ cwd: process.cwd(), edge: edgeTemplate, label }), values['new-session']);
const findEdge = () => resolveEdge(edgeTemplate, { label, secret, session: saved.session });
const sayEdge = (url: string) => {
  if (json) process.stdout.write(`${JSON.stringify({ event: 'edge', url, at: new Date().toISOString() })}\n`);
};
const edge = await findEdge().catch((error: Error) => fail(error.message));
sayEdge(edge);

const log = json
  ? (line: string) => process.stdout.write(`${JSON.stringify({ event: 'log', message: line.replace(/^edgeport: /, ''), at: new Date().toISOString() })}\n`)
  : undefined;
if (saved.kept) (log ?? console.log)('edgeport: resuming the previous session, so browsers paired before stay paired (--new-session resets)');

const agent = new Agent({
  edge,
  secret,
  origin,
  hostHeader: values['host-header'],
  label,
  info: !values['no-info'],
  pair: !values['no-pair'],
  session: saved.session,
  fallback,
  log,
  relocate: isWildcardEdge(edgeTemplate)
    ? async () => {
        const next = await findEdge();
        sayEdge(next);
        return next;
      }
    : undefined,
  onReplaced: () => process.exit(1),
});
agent.start();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    agent.stop();
    process.exit(0);
  });
}
