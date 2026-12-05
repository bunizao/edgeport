// End-to-end check against a running `wrangler dev` edge on :8787.
import { Agent } from '../src/agent';
import { startOrigin } from './origin';

// Uses EDGE if set (a deployed edge, or one you started), otherwise starts
// `wrangler dev` with a throwaway test secret.
let wrangler: ReturnType<typeof Bun.spawn> | undefined;
let EDGE = process.env.EDGE;
const SECRET = process.env.EDGEPORT_SECRET ?? 'test-secret';
if (!EDGE) {
  const port = 8790 + Math.floor(Math.random() * 100);
  wrangler = Bun.spawn(['bunx', 'wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(port), '--var', `EDGEPORT_SECRET:${SECRET}`], { stdout: 'pipe', stderr: 'pipe' });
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

const hello = await (await fetch(`${EDGE}/hello?x=1`)).json() as any;
check('host header rewritten', hello.host === 'localhost:4321', hello);
check('query kept', hello.query === '?x=1', hello);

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

const ws = new WebSocket(`${EDGE.replace('http', 'ws')}/ws`, ['vite-hmr']);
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
const sent = await fetch(`${EDGE}/_edgeport/inbox`, { method: 'POST', headers: { origin: EDGE, 'content-type': 'application/json', 'x-edgeport-panel': '1' }, body: JSON.stringify({ text: 'hi' }) });
check('panel messages need Access', sent.status === 403 && (panelInfo as unknown as { compose: { enabled: boolean } }).compose.enabled === false, sent.status);
const inbox = (await (await fetch(`${EDGE}/_edgeport/connect`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify({ read: true }) })).json()) as { ok: boolean; messages: unknown[] };
check('agent reads an empty inbox', inbox.ok && inbox.messages.length === 0, inbox);

agent.stop();
await Bun.sleep(500);
const offline = await fetch(`${EDGE}/hello`);
check('offline page after agent stops', offline.status === 502);

origin.stop(true);
wrangler?.kill();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);

