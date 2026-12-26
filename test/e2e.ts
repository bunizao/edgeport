// End-to-end check against a running `wrangler dev` edge on :8787.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent';
import { startOrigin } from './origin';

// Uses EDGE if set (a deployed edge, or one you started), otherwise starts
// `wrangler dev` with a throwaway test secret.
let EDGE = process.env.EDGE;
const SECRET = process.env.EDGEPORT_SECRET ?? 'test-secret';
async function startEdge(panel: 'on' | 'off') {
  const port = (panel === 'on' ? 8790 : 8890) + Math.floor(Math.random() * 100);
  const state = mkdtempSync(join(tmpdir(), 'edgeport-e2e-'));
  const worker = Bun.spawn([
    'bunx', 'wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(port),
    '--var', `EDGEPORT_SECRET:${SECRET}`, '--var', `EDGEPORT_PANEL:${panel}`, '--persist-to', state,
  ], { stdout: 'pipe', stderr: 'pipe' });
  process.once('exit', () => {
    worker.kill();
    rmSync(state, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    const up = await fetch(url).then((response) => response.status === 503, () => false);
    if (up) return url;
    await Bun.sleep(500);
  }
  throw new Error('wrangler dev did not start');
}
const local = !EDGE;
EDGE ??= await startEdge('on');
const origin = startOrigin();
const settings = { secret: SECRET, origin: `http://127.0.0.1:${origin.port}`, hostHeader: 'localhost:4321', pair: false };
const SESSION = crypto.randomUUID();
const FALLBACK = 'https://example.com/last-build?b=1&c=<x>';
const agent = new Agent({ ...settings, edge: EDGE, session: SESSION, fallback: FALLBACK, log: (line) => console.log('  [agent]', line) });
agent.start();
await Bun.sleep(1500);

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
};

const appCookie = 'app=kept; __edgeport_pair=test; CF_Authorization=test';
const hello = await (await fetch(`${EDGE}/hello?x=1`, { headers: {
  cookie: appCookie, 'cf-access-jwt-assertion': 'edge-only', 'cf-access-client-secret': 'edge-only', authorization: 'Bearer app-only',
} })).json() as any;
check('host header rewritten', hello.host === 'localhost:4321', hello);
check('query kept', hello.query === '?x=1', hello);
check('only app credentials reach the HTTP origin', hello.cookie === 'app=kept' && !hello.access && !hello.accessClient && hello.authorization === 'Bearer app-only');

const cookies = await fetch(`${EDGE}/cookies`);
check('multiple set-cookie kept', cookies.headers.getSetCookie().length === 2, cookies.headers.getSetCookie());

const body = 'x'.repeat(300_000);
const echo = await fetch(`${EDGE}/echo`, { method: 'POST', body, headers: { 'content-type': 'text/plain' } });
check('request body streamed', (await echo.text()) === body);

const t0 = Date.now();
// Ask for identity: compression on the way out may batch small chunks.
const stream = await fetch(`${EDGE}/stream`, { headers: { 'accept-encoding': 'identity' } });
const reader = stream.body!.getReader();
const first = await reader.read();
const firstAt = Date.now() - t0;
let rest = '';
for (;;) { const r = await reader.read(); if (r.done) break; rest += new TextDecoder().decode(r.value); }
check("response streams incrementally", firstAt < 800 && rest.includes("chunk2"), { firstAt, rest });

// What Cloudflare counts: messages from the agent to the edge.
const countMessages = async (run: () => Promise<unknown>) => {
  const send = WebSocket.prototype.send;
  let count = 0;
  WebSocket.prototype.send = function (this: WebSocket, data: any) {
    if (this.url.includes('/_edgeport/connect') && typeof data !== 'string') count++;
    return send.call(this, data);
  };
  await run().finally(() => (WebSocket.prototype.send = send));
  return count;
};
const together = await countMessages(() => Promise.all(Array.from({ length: 30 }, () => fetch(`${EDGE}/entry.js`).then((response) => response.text()))));
check('30 small responses take fewer than 30 messages', together > 0 && together < 30, together);

const big = await fetch(`${EDGE}/big`);
const bigBuf = new Uint8Array(await big.arrayBuffer());
check('5 MB body intact', bigBuf.length === 5 * 1024 * 1024 && bigBuf.every((b) => b === 7), bigBuf.length);

const redirect = await fetch(`${EDGE}/redirect`, { redirect: 'manual' });
check('redirect passes through', redirect.status === 302 && redirect.headers.get('location') === '/hello', redirect.status);

const empty = await fetch(`${EDGE}/empty`);
check('204 without body', empty.status === 204);

const missing = await fetch(`${EDGE}/nope`);
check('404 passes through', missing.status === 404);

const wsOptions = { headers: { cookie: appCookie }, protocols: ['vite-hmr'] };
const ws = new WebSocket(`${EDGE.replace('http', 'ws')}/ws?check-cookies`, wsOptions as unknown as string[]);
const wsResult = await new Promise<string>((resolve) => {
  ws.onopen = () => ws.send('ping');
  ws.onmessage = (e) => resolve(`${ws.protocol}|${e.data}`);
  ws.onerror = () => resolve('error');
  setTimeout(() => resolve('timeout'), 5000);
});
check('websocket bridged with subprotocol', wsResult === 'vite-hmr|echo:ping', wsResult);
ws.close();

const bad = new WebSocket(`${EDGE.replace('http', 'ws')}/_edgeport/connect`);
const badResult = await new Promise<string>((resolve) => { bad.onopen = () => resolve('open'); bad.onerror = () => resolve('rejected'); bad.onclose = () => resolve('rejected'); setTimeout(() => resolve('timeout'), 3000); });
check('agent endpoint rejects missing secret', badResult === 'rejected', badResult);

const page = await (await fetch(`${EDGE}/page`, { headers: { accept: 'text/html', 'sec-fetch-dest': 'document', 'accept-encoding': 'identity' } })).text();
check('panel injected into HTML', page.includes('data-edgeport-panel') && page.includes('<title>Page</title>'), page.slice(0, 200));
const said = await fetch(`${EDGE}/_edgeport/connect`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify({ say: 'hello panel' }) });
await Bun.sleep(300);
const panelInfo = (await (await fetch(`${EDGE}/_edgeport/info`)).json()) as { agentConnected: boolean; messages: { text: string }[]; info: { label?: string } };
check('panel info: agent, messages, label', said.ok && panelInfo.agentConnected && panelInfo.messages.at(-1)?.text === 'hello panel' && Boolean(panelInfo.info.label), panelInfo);
const unsaid = await fetch(`${EDGE}/_edgeport/connect`, { method: 'POST', body: JSON.stringify({ say: 'x' }) });
check('say needs the secret', unsaid.status === 401, unsaid.status);

const agentPost = (body: object) => fetch(`${EDGE}/_edgeport/connect`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ url?: string; messages?: { text: string }[] }>);
const panelPost = (headers: Record<string, string>) => fetch(`${EDGE}/_edgeport/info`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ text: 'make the header blue' }) });
check('panel write refused without pairing', (await panelPost({ origin: EDGE, 'x-edgeport-panel': '1' })).status === 403);
const unread = (await agentPost({ inbox: { wait: 20 } })) as { paired?: boolean };
check('an inbox that nobody can write to answers at once and says so', unread.paired === false, unread);
const { url: pairUrl } = await agentPost({ pair: true });
const redeem = (url: string) => fetch(url.replace(/^https?:\/\/[^/]+/, EDGE!), { redirect: 'manual' });
const redemptions = await Promise.all([redeem(pairUrl!), redeem(pairUrl!)]);
const redeemed = redemptions.find((response) => response.status === 303);
const cookie = (redeemed?.headers.get('set-cookie') ?? '').split(';')[0]!;
check('pairing link sets an HttpOnly SameSite=Strict cookie', Boolean(redeemed && /HttpOnly/.test(redeemed.headers.get('set-cookie') ?? '') && /SameSite=Strict/.test(redeemed.headers.get('set-cookie') ?? '')));
check('concurrent pair redemptions have a single winner', redemptions.map((response) => response.status).sort().join() === '303,410');
check('cross-origin write refused even when paired', (await panelPost({ cookie, origin: 'https://evil.example', 'x-edgeport-panel': '1' })).status === 403);
check('forged cookie refused', (await panelPost({ cookie: cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')), origin: EDGE, 'x-edgeport-panel': '1' })).status === 403);
check('paired browser can message the agent', (await panelPost({ cookie, origin: EDGE, 'x-edgeport-panel': '1' })).ok);
const shown = (await (await fetch(`${EDGE}/_edgeport/info`, { headers: { cookie } })).json()) as { canWrite: boolean; sent: unknown[] };
const hidden = (await (await fetch(`${EDGE}/_edgeport/info`)).json()) as { canWrite: boolean; sent: unknown[] };
check('sent messages hidden from unpaired browsers', shown.canWrite && shown.sent.length === 1 && !hidden.canWrite && hidden.sent.length === 0, { shown, hidden });
const { url: secondPair } = await agentPost({ pair: true });
const secondCookie = (await redeem(secondPair!)).headers.get('set-cookie')!.split(';')[0]!;
const secondView = await fetch(`${EDGE}/_edgeport/info`, { headers: { cookie: secondCookie } }).then((response) => response.json()) as { canWrite: boolean; sent: unknown[] };
check('another paired browser cannot read the first browser’s messages', secondView.canWrite && secondView.sent.length === 0);

const inboxes = await Promise.all([agentPost({ inbox: {} }), agentPost({ inbox: {} })]);
const messages = inboxes.flatMap((inbox) => inbox.messages ?? []);
check('concurrent inbox reads deliver each message once', messages.length === 1 && messages[0]?.text === 'make the header blue');
const panelJson = (body: object, as = cookie) => fetch(`${EDGE}/_edgeport/info`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: as, origin: EDGE, 'x-edgeport-panel': '1' }, body: JSON.stringify(body) });
const phone = (await (await panelJson({ pair: true, next: '/page' })).json()) as { url?: string };
const phoneRedeem = await redeem(phone.url!);
const phoneCookie = (phoneRedeem.headers.get('set-cookie') ?? '').split(';')[0]!;
check('paired browser can pair a phone that lands on the same page', phoneRedeem.status === 303 && phoneRedeem.headers.get('location') === '/page' && phoneCookie.startsWith('__edgeport_pair='), phoneRedeem.headers.get('location'));
check('unpaired browser cannot mint pairing links', (await panelJson({ pair: true }, '')).status === 403);
await panelJson({ text: 'this one', context: { page: '/page', viewport: '390×844', element: { selector: 'a.cta', text: 'Go' }, errors: ['TypeError: x'], evil: 'dropped' } }, phoneCookie);
const inbox3 = (await agentPost({ inbox: {} })) as { messages?: { context?: Record<string, unknown> }[] };
check('message carries cleaned page context', JSON.stringify(inbox3.messages?.[0]?.context) === JSON.stringify({ page: '/page', viewport: '390×844', element: { selector: 'a.cta', text: 'Go' }, errors: ['TypeError: x'] }), inbox3);
const qrOk = await fetch(`${EDGE}/_edgeport/qr?u=${encodeURIComponent(`${EDGE}/page`)}`);
const qrBad = await fetch(`${EDGE}/_edgeport/qr?u=${encodeURIComponent('https://evil.example/')}`);
check('QR codes only for URLs on this preview', qrOk.ok && (qrOk.headers.get('content-type') ?? '').includes('svg') && qrBad.status === 400, [qrOk.status, qrBad.status]);

const navigationHeaders = { accept: 'text/html', 'sec-fetch-dest': 'document', 'accept-encoding': 'identity' };
const learnedCookie = (await fetch(`${EDGE}/page?learning=1`, { headers: navigationHeaders })).headers.getSetCookie().find((value) => value.startsWith('__edgeport_client='))!.split(';')[0]!;
for (const resource of ['/entry.js', '/nope', '/hello']) {
  await (await fetch(`${EDGE}${resource}`, { headers: { cookie: learnedCookie, 'sec-fetch-dest': 'script' } })).arrayBuffer();
}
await Bun.sleep(2300);
const learned = await fetch(`${EDGE}/page`, { headers: navigationHeaders }).then((response) => response.text());
check('learning preloads only successful JavaScript responses on the preview origin',
  learned.includes(`rel="modulepreload" href="${EDGE}/entry.js"`) &&
  !learned.includes(`href="${EDGE}/hello"`) && !learned.includes(`href="${EDGE}/nope"`));

const { url: stalePair } = await agentPost({ pair: true });
check('previous inbox can still receive a message before reconnect', (await panelPost({ cookie, origin: EDGE, 'x-edgeport-panel': '1' })).ok);
agent.stop();
await Bun.sleep(500);
const offline = await fetch(`${EDGE}/hello`);
check('offline response after agent stops', offline.status === 503 && offline.headers.get('x-edgeport-offline') === '1');
const offlinePage = await fetch(`${EDGE}/hello`, { headers: { accept: 'text/html' } }).then((response) => response.text());
check('offline page says when the agent was last live', offlinePage.includes('Last live') && offlinePage.includes('is paused'), offlinePage.slice(0, 400));
check('offline page links the escaped fallback', offlinePage.includes('href="https://example.com/last-build?b=1&#38;c=%3Cx%3E"'), offlinePage.slice(0, 1200));
const ownName = await fetch(`${EDGE}/_edgeport/connect`, { headers: { authorization: `Bearer ${SECRET}`, 'x-edgeport-session': SESSION } }).then((r) => r.json()) as any;
check('status without an agent is not taken', !ownName.agentConnected && !ownName.yours, ownName);

agent.start();
await Bun.sleep(1000);
const reconnectedView = await fetch(`${EDGE}/_edgeport/info`, { headers: { cookie } }).then((response) => response.json()) as { canWrite: boolean; sent: unknown[] };
check('reconnecting the same agent preserves pairing', reconnectedView.canWrite && reconnectedView.sent.length === 2);
const held = await fetch(`${EDGE}/_edgeport/connect`, { headers: { authorization: `Bearer ${SECRET}`, 'x-edgeport-session': SESSION } }).then((r) => r.json()) as any;
const other = await fetch(`${EDGE}/_edgeport/connect`, { headers: { authorization: `Bearer ${SECRET}`, 'x-edgeport-session': crypto.randomUUID() } }).then((r) => r.json()) as any;
check('status tells an agent its own earlier run holds the name', held.agentConnected && held.yours && other.agentConnected && !other.yours, { held, other });
agent.stop();
await Bun.sleep(500);

// A restarted process (new Agent object) that saved its session keeps the pairing.
const restarted = new Agent({ ...settings, edge: EDGE, session: SESSION });
restarted.start();
await Bun.sleep(1000);
const restartedView = await fetch(`${EDGE}/_edgeport/info`, { headers: { cookie } }).then((response) => response.json()) as { canWrite: boolean; sent: unknown[] };
check('a restarted agent with the saved session keeps pairing and messages', restartedView.canWrite && restartedView.sent.length === 2, restartedView);
restarted.stop();
await Bun.sleep(500);

const replacement = new Agent({ ...settings, hostHeader: undefined, edge: EDGE, info: false });
replacement.start();
await Bun.sleep(1000);
const fresh = await fetch(`${EDGE}/_edgeport/info`, { headers: { cookie } }).then((response) => response.json()) as {
  agentConnected: boolean; canWrite: boolean; sent: unknown[]; messages: unknown[]; info: object;
};
check('a replacement agent starts with an empty panel', fresh.agentConnected && !fresh.canWrite && !fresh.sent.length && !fresh.messages.length && !Object.keys(fresh.info).length);
check('the prior session cookie is refused', (await panelPost({ cookie, origin: EDGE, 'x-edgeport-panel': '1' })).status === 403);
check('the prior session pairing link is refused', (await redeem(stalePair!)).status === 410);
check('the prior session inbox is cleared', (await agentPost({ inbox: {} })).messages?.length === 0);

const picky = await fetch(`${EDGE}/picky`);
check('a dev server that refuses the host gets its own name', picky.status === 200 && (await picky.text()) === 'welcome', picky.status);
const forbidden = await fetch(`${EDGE}/private`);
check('any other 403 passes through', forbidden.status === 403 && (await forbidden.text()) === 'members only');
replacement.stop();

// Two agents for one hostname: the older one gives way instead of throwing the
// newer one out. The edge takes about ten seconds to tell it, so both cases run
// at once, on two hostnames.
const giveWay = async (edge: string, sameFolder: boolean) => {
  let gaveWay = 0;
  const session = crypto.randomUUID();
  const contender = (own: string) => new Agent({ ...settings, edge, session: own, info: false, log: () => {}, onReplaced: () => gaveWay++ });
  const older = contender(sameFolder ? session : crypto.randomUUID());
  older.start();
  await Bun.sleep(700);
  const newer = contender(session);
  newer.start();
  for (let i = 0; i < 40 && !gaveWay; i++) await Bun.sleep(500);
  await Bun.sleep(1500);
  const state = await fetch(`${edge}/_edgeport/connect`, { headers: { authorization: `Bearer ${SECRET}`, 'x-edgeport-session': session } }).then((r) => r.json()) as any;
  newer.stop();
  older.stop();
  return { gaveWay, connected: state.agentConnected, yours: state.yours };
};
if (local) {
  const [stranger, twin] = await Promise.all([giveWay(EDGE, false), giveWay(EDGE.replace('127.0.0.1', 'localhost'), true)]);
  check('an older agent gives way to a newer one', stranger.gaveWay === 1 && stranger.connected && stranger.yours, stranger);
  check('so does an older agent of the same folder', twin.gaveWay === 1 && twin.connected, twin);
}

const lines: string[] = [];
const watched = (options: object) => new Agent({ ...settings, edge: EDGE!, info: false, log: (line) => lines.push(line), ...options });
const stranger = watched({ secret: 'not-the-secret' });
stranger.start();
await Bun.sleep(2500);
stranger.stop();
check('a refused secret is named, once', lines.length === 1 && lines[0]!.includes('refuses EDGEPORT_SECRET'), lines);

const early = watched({ origin: 'http://localhost:9' });
early.start();
await Bun.sleep(700);
const waiting = await fetch(`${EDGE}/page`, { headers: navigationHeaders });
const waitingHtml = await waiting.text();
const waitingScript = await fetch(`${EDGE}/entry.js`);
const waitingHead = await fetch(`${EDGE}/page`, { method: 'HEAD' });
check('a dev server that is not there gets a page that waits for it', waiting.status === 502 && waitingHtml.includes('Waiting for the dev server') && waitingHtml.includes('data-edgeport-panel'), waitingHtml.slice(0, 300));
check('other requests to it say so too', waitingScript.status === 502 && !(await waitingScript.text()).includes('<') && waitingHead.headers.get('x-edgeport-waiting') === '1');
check('its owner reads it once', lines.filter((line) => line.includes('Is the dev server running?')).length === 1, lines);
early.stop();

if (local) {
  const disabledEdge = await startEdge('off');
  const disabledAgent = new Agent({ ...settings, edge: disabledEdge });
  disabledAgent.start();
  await Bun.sleep(1000);
  const disabledPage = await fetch(`${disabledEdge}/page`, { headers: navigationHeaders }).then((response) => response.text());
  const routes = await Promise.all([
    fetch(`${disabledEdge}/_edgeport/info`),
    fetch(`${disabledEdge}/_edgeport/info`, { method: 'POST' }),
    fetch(`${disabledEdge}/_edgeport/pair`),
    fetch(`${disabledEdge}/_edgeport/connect`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: '{"pair":true}' }),
  ]);
  check('panel off blocks panel APIs and still serves the preview', disabledPage.includes('<title>Page</title>') && !disabledPage.includes('data-edgeport-panel') && routes.every((response) => response.status === 404));
  disabledAgent.stop();
}

origin.stop(true);
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);

