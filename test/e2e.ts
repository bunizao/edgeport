// End-to-end check against a running `wrangler dev` edge on :8787.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent';
import { startOrigin } from './origin';

// Uses EDGE if set (a deployed edge, or one you started), otherwise starts
// `wrangler dev` with a throwaway test secret.
let wrangler: ReturnType<typeof Bun.spawn> | undefined;
let EDGE = process.env.EDGE;
const SECRET = process.env.EDGEPORT_SECRET ?? 'test-secret';
if (!EDGE) {
  const port = 8790 + Math.floor(Math.random() * 100);
  wrangler = Bun.spawn(['bunx', 'wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(port), '--var', `EDGEPORT_SECRET:${SECRET}`, '--persist-to', mkdtempSync(join(tmpdir(), 'edgeport-e2e-'))], { stdout: 'pipe', stderr: 'pipe' });
  EDGE = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (i > 120) throw new Error('wrangler dev did not start');
    const up = await fetch(EDGE).then((r) => r.status === 502, () => false);
    if (up) break;
    await Bun.sleep(500);
  }
}
const origin = startOrigin();
const agent = new Agent({ edge: EDGE, secret: SECRET, origin: `http://127.0.0.1:${origin.port}`, hostHeader: 'localhost:4321', log: (l) => console.log('  [agent]', l) });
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
const { url: pairUrl } = await agentPost({ pair: true });
const redeemed = await fetch(pairUrl!.replace(/^https?:\/\/[^/]+/, EDGE), { redirect: 'manual' });
const cookie = (redeemed.headers.get('set-cookie') ?? '').split(';')[0]!;
check('pairing link sets an HttpOnly SameSite=Strict cookie', redeemed.status === 303 && /HttpOnly/.test(redeemed.headers.get('set-cookie') ?? '') && /SameSite=Strict/.test(redeemed.headers.get('set-cookie') ?? ''), redeemed.headers.get('set-cookie'));
check('pairing link works once', (await fetch(pairUrl!.replace(/^https?:\/\/[^/]+/, EDGE), { redirect: 'manual' })).status === 410);
check('cross-origin write refused even when paired', (await panelPost({ cookie, origin: 'https://evil.example', 'x-edgeport-panel': '1' })).status === 403);
check('forged cookie refused', (await panelPost({ cookie: cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')), origin: EDGE, 'x-edgeport-panel': '1' })).status === 403);
check('paired browser can message the agent', (await panelPost({ cookie, origin: EDGE, 'x-edgeport-panel': '1' })).ok);
const shown = (await (await fetch(`${EDGE}/_edgeport/info`, { headers: { cookie } })).json()) as { canWrite: boolean; sent: unknown[] };
const hidden = (await (await fetch(`${EDGE}/_edgeport/info`)).json()) as { canWrite: boolean; sent: unknown[] };
check('sent messages shown only to the paired browser', shown.canWrite && shown.sent.length === 1 && !hidden.canWrite && hidden.sent.length === 0, { shown, hidden });
const inbox1 = await agentPost({ inbox: {} });
const inbox2 = await agentPost({ inbox: {} });
check('agent reads the inbox once', inbox1.messages?.[0]?.text === 'make the header blue' && inbox2.messages?.length === 0, { inbox1, inbox2 });
const panelJson = (body: object) => fetch(`${EDGE}/_edgeport/info`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: EDGE, 'x-edgeport-panel': '1' }, body: JSON.stringify(body) });
await panelJson({ text: 'this one', context: { page: '/page', viewport: '390×844', element: { selector: 'a.cta', text: 'Go' }, errors: ['TypeError: x'], evil: 'dropped' } });
const inbox3 = (await agentPost({ inbox: {} })) as { messages?: { context?: Record<string, unknown> }[] };
check('message carries cleaned page context', JSON.stringify(inbox3.messages?.[0]?.context) === JSON.stringify({ page: '/page', viewport: '390×844', element: { selector: 'a.cta', text: 'Go' }, errors: ['TypeError: x'] }), inbox3);
const phone = (await (await panelJson({ pair: true, next: '/page' })).json()) as { url?: string };
const phoneRedeem = await fetch(phone.url!.replace(/^https?:\/\/[^/]+/, EDGE), { redirect: 'manual' });
check('paired browser can pair a phone that lands on the same page', phoneRedeem.status === 303 && phoneRedeem.headers.get('location') === '/page' && /__edgeport_pair=/.test(phoneRedeem.headers.get('set-cookie') ?? ''), phoneRedeem.headers.get('location'));
const unpairedPhone = await fetch(`${EDGE}/_edgeport/info`, { method: 'POST', headers: { 'content-type': 'application/json', origin: EDGE, 'x-edgeport-panel': '1' }, body: JSON.stringify({ pair: true }) });
check('unpaired browser cannot mint pairing links', unpairedPhone.status === 403, unpairedPhone.status);
const qrOk = await fetch(`${EDGE}/_edgeport/qr?u=${encodeURIComponent(`${EDGE}/page`)}`);
const qrBad = await fetch(`${EDGE}/_edgeport/qr?u=${encodeURIComponent('https://evil.example/')}`);
check('QR codes only for URLs on this preview', qrOk.ok && (qrOk.headers.get('content-type') ?? '').includes('svg') && qrBad.status === 400, [qrOk.status, qrBad.status]);

agent.stop();
await Bun.sleep(500);
const offline = await fetch(`${EDGE}/hello`);
check('offline page after agent stops', offline.status === 502);

origin.stop(true);
wrangler?.kill();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);

