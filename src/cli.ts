#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Agent } from './agent';
import { down, findRunning, forgetRunning, noteRunning, stateFiles, up } from './background';
import { doctor } from './doctor';
import { readEdgeConfig } from './env-file';
import { AGENT_PATH, EDGEPORT_VERSION } from './protocol';
import { bundledWorker, setup } from './setup';
import { prepareSockets } from './socket';
import { TOKEN_URL } from './cloudflare';
import { defaultLabel, isWildcardEdge, resolveEdge } from './name';
import { loadSession, sessionFile } from './session';

const intro = `edgeport ${EDGEPORT_VERSION}: open a local dev server at your own Cloudflare hostname, hot reload included

  edgeport up <port|url> [-- <command>]   start the preview in the background, wait, print its URL
  edgeport down                           stop it
  edgeport say "<message>"                show a message in the preview panel
  edgeport pair                           one-time link that lets a browser message you
  edgeport inbox [--wait <seconds>]       read (and mark read) those messages
  edgeport [run] <port|url>               run the agent in the foreground
  edgeport setup [--host <hostname>]      deploy and configure everything (idempotent)
  edgeport doctor [<port|url>]            check every link and say how to fix it

edgeport <command> --help lists its options. Every command takes --json.
`;
const runUsage = `  --edge <url>           edgeport hostname (env EDGEPORT_EDGE); with a *, such as
                         https://*-preview.example.com, the agent fills in its name
  --label <name>         name for a wildcard edge (default: git branch); taken names
                         get -2, -3, ...
  --host-header <host>   Host header for the dev server, e.g. localhost:4321; without it
                         a dev server that refuses the preview's host gets localhost
  --no-info              don't report git and GitHub status to the panel
  --fallback <url>       https URL the offline page links to while the agent is down,
                         e.g. this branch's last deployed build
  --new-session          forget paired browsers and panel messages from earlier runs
                         (by default a restarted agent keeps them)
`;
const edgeUsage = `Finds the preview of this checkout by itself. Otherwise pass --edge, or set EDGEPORT_EDGE.
`;
const usages: Record<string, string> = {
  up: `edgeport up <port|url> [options] [-- <dev server command>]

Starts the agent in the background, and the dev server if a command is given and
nothing answers at the port yet. Returns once the page answers, and prints its URL.
If all of it runs already, it only prints the URL. A failure ends with the log's last lines.

  --path <path>          page to wait for and print (default /)
  --pair                 print a pairing link too
  --wait <seconds>       give up after this long (default 120)
${runUsage}`,
  down: `edgeport down: stops the agent and dev server that edgeport up started in this checkout
`,
  run: `edgeport [run] <port|url> [options]: runs the agent in the foreground

${runUsage}  --no-pair              don't print a pairing link on start
`,
  say: `edgeport say "<message>": shows a message in the preview panel
${edgeUsage}`,
  pair: `edgeport pair: prints a link that lets the browser that opens it message you (one use, 10 minutes)
${edgeUsage}`,
  inbox: `edgeport inbox [--wait <seconds>]: prints new messages from the panel, or nothing. Waits 25 s at most.
${edgeUsage}`,
  doctor: `edgeport doctor [<port|url>] [--edge <url>]: checks every link and says how to fix it
`,
  setup: `edgeport setup [options]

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

Needs CLOUDFLARE_API_TOKEN (without it, setup prints a link that creates one), and
CLOUDFLARE_ACCOUNT_ID when the token sees several accounts. The secret is never printed.
`,
};

const argv = process.argv.slice(2);
const named = Object.hasOwn(usages, argv[0] ?? '');
const command = named ? argv.shift()! : 'run';
// What follows -- belongs to the dev server.
const split = command === 'up' ? argv.indexOf('--') : -1;
const server = split < 0 ? [] : argv.splice(split).slice(1);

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
    pair: { type: 'boolean' },
    path: { type: 'string' },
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
  process.stdout.write(named ? usages[command]! : intro);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(`${EDGEPORT_VERSION}\n`);
  process.exit(0);
}

const json = Boolean(values.json);
const fail = (message: string): never => {
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  else process.stderr.write(`edgeport: ${message}\n`);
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
const files = stateFiles();
if (command === 'down') {
  const stopped = await down(files);
  if (json) process.stdout.write(`${JSON.stringify({ ok: true, stopped })}\n`);
  else process.stdout.write(stopped ? 'stopped\n' : 'nothing was running\n');
  process.exit(0);
}
// The preview of this checkout, unless another is asked for. A dotenv file or
// variable may name a different one than the agent was given.
const here = values.edge || command === 'run' || command === 'up' ? undefined : findRunning(files);
const config = readEdgeConfig({ edge: values.edge ?? here?.edge, envFile: values['env-path'], envEdgeTrusted });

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
  const result = (await response.json().catch(() => ({}))) as { ok?: boolean; url?: string; paired?: boolean; messages?: { text: string; at: string; from: string; context?: { page?: string; viewport?: string; element?: { selector: string; text?: string; html?: string }; errors?: string[] } }[]; error?: string };
  const ok = response.ok && result.ok !== false;
  if (json) process.stdout.write(`${JSON.stringify({ ...result, ok, edge: target })}\n`);
  else if (!ok) process.stderr.write(`edgeport: ${target} answered ${response.status}${result.error ? `: ${result.error}` : ''}\n`);
  else if (command === 'pair') process.stdout.write(`${result.url}\n`);
  else if (command === 'inbox') {
    if (!result.messages?.length && result.paired === false) process.stdout.write('no browser is paired, so nobody can write: no need to look again\n');
    for (const m of result.messages ?? []) {
      const c = m.context;
      process.stdout.write(`[${m.at}] ${m.from}${c?.page ? ` on ${c.page}` : ''}${c?.viewport ? ` (${c.viewport})` : ''}: ${m.text}\n`);
      if (c?.element) process.stdout.write(`  element: ${c.element.selector}${c.element.text ? ` "${c.element.text}"` : ''}\n${c.element.html ? `  html: ${c.element.html}\n` : ''}`);
      for (const e of c?.errors ?? []) process.stdout.write(`  error: ${e}\n`);
    }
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
if (command === 'up') {
  const path = values.path ?? '/';
  if (!path.startsWith('/')) fail('--path must start with /');
  const flags = argv.filter((arg, index) => {
    // For `up` alone.
    if (['--pair', '--json'].includes(arg) || /^--(?:path|wait)=/.test(arg)) return false;
    return !['--path', '--wait'].includes(arg) && !['--path', '--wait'].includes(argv[index - 1] ?? '');
  });
  const result = await up({
    files,
    origin,
    secret,
    path,
    agent: [process.execPath, ...process.execArgv, process.argv[1]!, 'run', ...flags, '--no-pair'],
    server: server.length ? server : undefined,
    limitMs: 1000 * (Number(values.wait) || 120),
  });
  const pairUrl = result.ok && values.pair
    ? await fetch(new URL(AGENT_PATH, result.edge), { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: '{"pair":true}' })
        .then((response) => response.json() as Promise<{ url?: string }>).then(({ url }) => url, () => undefined)
    : undefined;
  if (json) process.stdout.write(`${JSON.stringify({ ...result, ...(pairUrl ? { pair: pairUrl } : {}) })}\n`);
  else if (result.ok) process.stdout.write(`${result.url} (${result.status})\n${pairUrl ? `pair: ${pairUrl}\n` : ''}local: ${origin}, log: ${files.log}\n`);
  else process.stderr.write(`edgeport: ${result.error}\n${result.log ? `${result.log}\n` : ''}`);
  process.exit(result.ok ? 0 : 1);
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
  onConnected: (at) => noteRunning(files, { edge: at, origin, session: saved.session }),
  onReplaced: () => {
    forgetRunning(files);
    process.exit(1);
  },
});
agent.start();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    agent.stop();
    forgetRunning(files);
    process.exit(0);
  });
}
