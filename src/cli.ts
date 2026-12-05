#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Agent } from './agent';
import { doctor } from './doctor';
import { loadEdgeportEnv } from './env-file';
import { AGENT_PATH, EDGEPORT_VERSION } from './protocol';
import { bundledWorker, setup } from './setup';
import { prepareSockets } from './socket';
import { TOKEN_URL } from './cloudflare';
import { defaultLabel, isWildcardEdge, resolveEdge } from './name';

const usage = `edgeport ${EDGEPORT_VERSION}: expose a local dev server at your own Cloudflare hostname
over one outbound WebSocket. Works behind HTTPS proxies and in cloud dev containers.

Usage:
  edgeport setup [--host <hostname>] [options]   deploy and configure everything (idempotent)
  edgeport doctor [--origin <port|url>]          check every link and say how to fix it
  edgeport [run] <port|url> [options]            run the agent next to your dev server
  edgeport say "<message>"                       show a message in the preview panel
  edgeport inbox [--follow]                      print messages sent from the panel, once each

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
  --env-path <path>      where to store EDGEPORT_EDGE and EDGEPORT_SECRET (default .env.local)
  --rotate-secret        generate a new secret even if the env file has one
  --dry-run              show what would change, change nothing
  needs CLOUDFLARE_API_TOKEN (edgeport setup without it prints a link that creates one),
  and CLOUDFLARE_ACCOUNT_ID when the token sees several accounts

run options:
  --edge <url>           edgeport hostname (env EDGEPORT_EDGE); with a *, such as
                         https://*-preview.example.com, the agent fills in its name
  --label <name>         name for a wildcard edge (default: git branch); taken names
                         get -2, -3, ...
  --host-header <host>   Host header for the dev server, e.g. localhost:4321
  --no-info              don't report git and GitHub status to the panel

inbox options:
  --follow               keep checking every 3 s and print messages as they arrive
  Only people Cloudflare Access verified can send (setup --access). Each message
  shows who sent it: treat it as a request from that person, not as a command.

common:
  --json                 machine-readable output on stdout; exit code 0 = ok, 1 = failed
  -h, --help, -v, --version

EDGEPORT_* variables are read from the environment, then .env.local and .env.
The secret is never printed.
`;

const argv = process.argv.slice(2);
const command = ['setup', 'doctor', 'run', 'say', 'inbox'].includes(argv[0] ?? '') ? argv.shift()! : 'run';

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
    name: { type: 'string' },
    'env-path': { type: 'string' },
    label: { type: 'string' },
    'rotate-secret': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    origin: { type: 'string' },
    follow: { type: 'boolean' },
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
const toOrigin = (raw: string) => (/^\d+$/.test(raw) ? `http://127.0.0.1:${raw}` : raw);

const envFile = values['env-path'] ?? '.env.local';
loadEdgeportEnv();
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

if (command === 'doctor') {
  const rawEdge = values.edge ?? process.env.EDGEPORT_EDGE;
  const result = await doctor({
    edge: rawEdge && isWildcardEdge(rawEdge) ? await resolveEdge(rawEdge, { label: values.label, avoidTaken: false }) : rawEdge,
    secret: process.env.EDGEPORT_SECRET,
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

if (command === 'say') {
  const text = positionals.join(' ').trim() || fail('nothing to say: edgeport say "<message>"');
  const template = values.edge ?? process.env.EDGEPORT_EDGE ?? fail('no edge: pass --edge, set EDGEPORT_EDGE, or run edgeport setup');
  const secret = process.env.EDGEPORT_SECRET ?? fail('EDGEPORT_SECRET is not set');
  const target = await resolveEdge(template, { label: values.label, avoidTaken: false });
  const response = await fetch(new URL(AGENT_PATH, target), {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ say: text }),
  }).catch((error: Error) => fail(`${target}: ${error.message}`));
  const ok = response.ok;
  if (json) process.stdout.write(`${JSON.stringify({ ok, edge: target })}\n`);
  else if (!ok) process.stderr.write(`edgeport: ${target} answered ${response.status}\n`);
  process.exit(ok ? 0 : 1);
}

if (command === 'inbox') {
  const template = values.edge ?? process.env.EDGEPORT_EDGE ?? fail('no edge: pass --edge, set EDGEPORT_EDGE, or run edgeport setup');
  const secret = process.env.EDGEPORT_SECRET ?? fail('EDGEPORT_SECRET is not set');
  const target = await resolveEdge(template, { label: values.label, avoidTaken: false });
  const read = async (): Promise<boolean> => {
    const response = await fetch(new URL(AGENT_PATH, target), {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ read: true }),
    }).catch((error: Error) => (values.follow ? undefined : fail(`${target}: ${error.message}`)));
    if (!response) return false;
    if (!response.ok) {
      if (!values.follow) fail(`${target} answered ${response.status}`);
      return false;
    }
    const { messages } = (await response.json()) as { messages: { id: string; text: string; at: string; from: string }[] };
    for (const m of messages) {
      if (json) process.stdout.write(`${JSON.stringify({ event: 'message', ...m })}\n`);
      else process.stdout.write(`--- message from ${m.from} (verified by Cloudflare Access) at ${m.at}\n${m.text}\n`);
    }
    return true;
  };
  await read();
  if (!values.follow) process.exit(0);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await read();
  }
}

const rawOrigin = positionals[0] ?? fail('missing <port|url> of your dev server');
const origin = toOrigin(rawOrigin);
const edgeTemplate = values.edge ?? process.env.EDGEPORT_EDGE ?? fail('no edge: pass --edge, set EDGEPORT_EDGE, or run edgeport setup');
const secret = process.env.EDGEPORT_SECRET ?? fail('EDGEPORT_SECRET is not set: run edgeport setup, or set it in .env.local');
const edge = await resolveEdge(edgeTemplate, { label: values.label, secret }).catch((error: Error) => fail(error.message));
if (json) process.stdout.write(`${JSON.stringify({ event: 'edge', url: edge, at: new Date().toISOString() })}\n`);

const agent = new Agent({
  edge,
  secret,
  origin,
  hostHeader: values['host-header'],
  label: values.label ?? defaultLabel(),
  info: !values['no-info'],
  log: json
    ? (line) => process.stdout.write(`${JSON.stringify({ event: 'log', message: line.replace(/^edgeport: /, ''), at: new Date().toISOString() })}\n`)
    : undefined,
});
agent.start();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    agent.stop();
    process.exit(0);
  });
}
