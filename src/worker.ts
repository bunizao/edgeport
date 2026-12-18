// edgeport edge: a Worker plus one Durable Object per hostname.
//
// The agent (running next to your dev server) dials in over a WebSocket at
// AGENT_PATH. Every other request to the hostname is multiplexed over that
// socket as a stream: plain HTTP is relayed with streaming bodies in both
// directions, and browser WebSockets (for example Vite HMR) are bridged
// frame by frame.

import { DurableObject } from 'cloudflare:workers';
import { type PanelContext, cleanContext, cleanText, safeNext } from './worker-text';
import { qrSvg } from './qr';
import {
  AGENT_PATH,
  AGENT_SESSION_HEADER,
  FALLBACK_HEADER,
  INFO_PATH,
  QR_PATH,
  type AgentInfo,
  EDGEPORT_VERSION,
  EDGE_HEADER,
  Frame,
  HOP_BY_HOP,
  PING_TEXT,
  PONG_TEXT,
  PROTOCOL_VERSION,
  decode,
  encode,
  isOriginPath,
  json,
  sendableCloseCode,
  text,
  type HeaderList,
  type ResponseHead,
  type SocketAccept,
  type SocketClose,
} from './protocol';
import { CLIENT_COOKIE, PreloadLearner, enhanceHtml, isHtmlNavigation } from './first-load';
import { panelScript } from './panel';
import { PAIR_CODE_TTL_MS, PAIR_COOKIE, PAIR_PATH, accessIdentity, pairedBrowser, pairCookie, randomCode, sameOriginWrite } from './pairing';
import { ACCESS_ASSERTION, ACCESS_COOKIE, AccessVerifier, accessConfig, forbidden, type AccessSettings } from './access';

export interface Env extends AccessSettings {
  EDGEPORT: DurableObjectNamespace<Relay>;
  /** Shared secret the agent presents as `Authorization: Bearer <secret>`. */
  EDGEPORT_SECRET: string;
  /** Set to "off" to leave HTML untouched (no learned preloads, no loading hint). */
  EDGEPORT_FIRST_LOAD?: string;
  EDGEPORT_PANEL?: string;
}

const ACCEPT_TIMEOUT_MS = 15_000;
const RESPONSE_TIMEOUT_MS = 100_000;
const MAX_PAIR_CODES = 8;
const MAX_PANEL_INFO_BYTES = 32 * 1024;
const PANEL_KEY = 'panel:state';
const OFFLINE_KEY = 'offline';
const OFFLINE_HEADER = 'x-edgeport-offline';
/** Agents ping every 20 s; one that misses three is treated as gone (a frozen container keeps its socket open). */
const AGENT_STALE_MS = 65_000;

/** What the offline page knows about the last agent. */
interface OfflineState {
  fallback?: string;
  lastSeen?: number;
}

/** Identity headers the edge sets after Access verification; never trusted from clients. */
const IDENTITY_HEADERS = ['x-edgeport-access-email', 'x-edgeport-access-sub', 'x-edgeport-access-common-name'];
const ACCESS_HEADERS = new Set([ACCESS_ASSERTION, 'cf-access-client-id', 'cf-access-client-secret']);
const EDGE_COOKIES = new Set([PAIR_COOKIE.toLowerCase(), ACCESS_COOKIE.toLowerCase(), CLIENT_COOKIE]);

const verifiers = new Map<string, AccessVerifier>();

function accessVerifier(env: Env, hostname: string): AccessVerifier | null {
  const config = accessConfig(env, hostname);
  if (!config) return null;
  const key = `${config.teamDomain}|${config.audiences.join(',')}`;
  let verifier = verifiers.get(key);
  if (!verifier) {
    verifier = new AccessVerifier(config);
    verifiers.set(key, verifier);
  }
  return verifier;
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of IDENTITY_HEADERS) headers.delete(name);

    const access = url.pathname === AGENT_PATH ? null : accessVerifier(env, url.hostname);
    if (access) {
      const result = await access.verify(request);
      if (!result.ok) return forbidden(result.reason);
      const { email, sub, commonName } = result.identity;
      if (email) headers.set('x-edgeport-access-email', email);
      if (sub) headers.set('x-edgeport-access-sub', sub);
      if (commonName) headers.set('x-edgeport-access-common-name', commonName);
    }

    const stub = env.EDGEPORT.get(env.EDGEPORT.idFromName(url.hostname));
    return stub.fetch(new Request(request, { headers }));
  },
} satisfies ExportedHandler<Env>;

interface PendingRequest {
  head: (head: ResponseHead) => void;
  fail: (error: Error) => void;
  writer?: WritableStreamDefaultWriter<Uint8Array>;
  headSent: boolean;
}

interface PendingSocket {
  accept: (accept: SocketAccept) => void;
  fail: (error: Error) => void;
}

interface Message {
  text: string;
  at: string;
}

interface InboxMessage {
  text: string;
  at: string;
  from: string;
  browser: string;
  read: boolean;
  context?: PanelContext;
}

interface PanelState {
  session: string;
  info?: AgentInfo;
  messages: Message[];
  inbox: InboxMessage[];
  pairs: { code: string; expires: number }[];
}

interface ClientAttachment {
  id: number;
}

export class Relay extends DurableObject<Env> {
  private requests = new Map<number, PendingRequest>();
  private opening = new Map<number, PendingSocket>();
  private learner: PreloadLearner;
  private recentWrites: number[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.learner = new PreloadLearner(ctx.storage);
    // Keepalives are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_TEXT, PONG_TEXT));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';

    if (url.pathname === AGENT_PATH) {
      if (request.method === 'POST') return this.agentPost(request, url);
      if (!upgrade) return this.status(request, url.hostname);
      return this.acceptAgent(request);
    }
    if (url.pathname === INFO_PATH || url.pathname === PAIR_PATH || url.pathname === QR_PATH) {
      if (this.env.EDGEPORT_PANEL === 'off') return panelError('preview panel is disabled', 404);
      if (url.pathname === PAIR_PATH || url.pathname === QR_PATH) {
        if (request.method !== 'GET') return panelError('method not allowed', 405);
        return url.pathname === PAIR_PATH ? this.redeemPair(url) : this.qr(url);
      }
      return request.method === 'POST' ? this.postFromPanel(request, url) : this.panelInfo(request, url);
    }

    const agent = this.agent();
    if (!agent) return this.offline(request, url);

    return upgrade ? this.bridgeSocket(request, agent, url) : this.relayRequest(request, agent, url);
  }

  // ---- agent connection -------------------------------------------------

  /** GET on the agent path: identifies the edge; with the secret, reports its state as JSON. */
  private async status(request: Request, hostname: string): Promise<Response> {
    const secret = this.env.EDGEPORT_SECRET;
    const presented = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    if (!presented) {
      return new Response('edgeport agent endpoint expects a WebSocket\n', { status: 426, headers: { [EDGE_HEADER]: EDGEPORT_VERSION } });
    }
    if (!secret || !(await sameSecret(presented, secret))) {
      return Response.json({ ok: false, error: 'secret mismatch' }, { status: 401, headers: { [EDGE_HEADER]: EDGEPORT_VERSION } });
    }
    return Response.json(
      {
        ok: true,
        version: EDGEPORT_VERSION,
        protocol: PROTOCOL_VERSION,
        agentConnected: Boolean(this.agent()),
        // The asking agent's own earlier run holds this name: it may take it back.
        yours: Boolean(this.agent()) && request.headers.get(AGENT_SESSION_HEADER) === this.agentSession(),
        access: Boolean(accessConfig(this.env, hostname)),
        firstLoad: this.env.EDGEPORT_FIRST_LOAD !== 'off',
        panel: this.env.EDGEPORT_PANEL !== 'off',
      },
      { headers: { [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store' } },
    );
  }

  // ---- preview panel -----------------------------------------------------

  private agentSession(agent = this.agent()): string | undefined {
    const session: unknown = agent?.deserializeAttachment();
    return typeof session === 'string' ? session : undefined;
  }

  private async panelState(session: string | undefined): Promise<PanelState | undefined> {
    if (!session) return undefined;
    const panel = await this.ctx.storage.get<PanelState>(PANEL_KEY);
    return panel?.session === session && this.agentSession() === session ? panel : undefined;
  }

  private async updatePanel<T>(session: string, update: (panel: PanelState) => T): Promise<T | undefined> {
    return this.ctx.storage.transaction(async (txn) => {
      const panel = await txn.get<PanelState>(PANEL_KEY);
      if (panel?.session !== session || session !== this.agentSession()) return undefined;
      const result = update(panel);
      if (result !== undefined) await txn.put(PANEL_KEY, panel);
      return result;
    });
  }

  /** The secret gives the local CLI access to the active agent's panel. */
  private async agentPost(request: Request, url: URL): Promise<Response> {
    const secret = this.env.EDGEPORT_SECRET;
    const presented = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    if (!secret || !(await sameSecret(presented, secret))) return panelError('secret mismatch', 401);
    if (this.env.EDGEPORT_PANEL === 'off') return panelError('preview panel is disabled', 404);
    const session = this.agentSession();
    if (!session) return panelError('start the agent before using the preview panel', 409);
    const body = (await request.json().catch(() => null)) as { say?: unknown; pair?: unknown; inbox?: { wait?: unknown } } | null;
    if (!body) return panelError('invalid request body', 400);

    if (typeof body.say === 'string') {
      const text = cleanText(body.say);
      if (!text) return panelError('empty message', 400);
      const at = new Date().toISOString();
      const added = await this.updatePanel(session, (panel) => {
        panel.messages = panel.messages.concat({ text, at }).slice(-30);
        return true;
      });
      return added ? panelJson({ ok: true }) : panelError('agent session ended', 409);
    }

    if (body.pair === true) {
      const code = randomCode();
      const now = Date.now();
      const added = await this.updatePanel(session, (panel) => {
        panel.pairs = panel.pairs.filter((pair) => pair.expires > now).slice(1 - MAX_PAIR_CODES);
        panel.pairs.push({ code, expires: now + PAIR_CODE_TTL_MS });
        return true;
      });
      return added
        ? panelJson({ ok: true, url: `${url.origin}${PAIR_PATH}?code=${code}`, expiresInSeconds: PAIR_CODE_TTL_MS / 1000 })
        : panelError('agent session ended', 409);
    }

    if (body.inbox) {
      const wait = Math.min(25, Math.max(0, Number(body.inbox.wait) || 0));
      const deadline = Date.now() + wait * 1000;
      for (;;) {
        const panel = await this.panelState(session);
        if (!panel) return panelError('agent session ended', 409);
        if (panel.inbox.some((message) => !message.read)) {
          const messages = await this.updatePanel(session, (current) => {
            const unread = [];
            for (const message of current.inbox) {
              if (message.read) continue;
              message.read = true;
              unread.push({ text: message.text, at: message.at, from: message.from, ...(message.context ? { context: message.context } : {}) });
            }
            return unread;
          });
          return messages ? panelJson({ ok: true, messages }) : panelError('agent session ended', 409);
        }
        if (Date.now() >= deadline) return panelJson({ ok: true, messages: [] });
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    return panelError('expected say, pair or inbox', 400);
  }

  /** A QR code for a URL on this preview, so a phone can open it. */
  private qr(url: URL): Response {
    const target = url.searchParams.get('u') ?? '';
    let ok = false;
    try {
      ok = new URL(target).origin === url.origin;
    } catch {}
    if (!ok || target.length > 213) return new Response('not a URL on this preview\n', { status: 400, headers: { [EDGE_HEADER]: EDGEPORT_VERSION } });
    return new Response(qrSvg(target), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=600', 'referrer-policy': 'no-referrer', [EDGE_HEADER]: EDGEPORT_VERSION } });
  }

  /** Opening a pairing link: one use, ten minutes, then this browser may message the agent. */
  private async redeemPair(url: URL): Promise<Response> {
    const session = this.agentSession();
    const code = url.searchParams.get('code');
    const secret = this.env.EDGEPORT_SECRET;
    if (!session || !secret || !code || !/^[\w-]{24}$/.test(code)) return panelError('pairing link expired', 410);

    const now = Date.now();
    const redeemed = await this.updatePanel(session, (panel) => {
      const index = panel.pairs.findIndex((pair) => pair.code === code && pair.expires > now);
      if (index < 0) return undefined;
      panel.pairs.splice(index, 1);
      return true;
    });
    if (!redeemed) return panelError('pairing link expired or already used', 410);
    return new Response(null, {
      status: 303,
      headers: { location: safeNext(url.searchParams.get('next')), 'set-cookie': await pairCookie(secret, url.hostname, session), ...PANEL_HEADERS },
    });
  }

  private async postFromPanel(request: Request, url: URL): Promise<Response> {
    if (!sameOriginWrite(request, url)) return panelError('cross-origin', 403);
    const session = this.agentSession();
    if (!session) return panelError('start the agent before using the preview panel', 409);
    const browser = await pairedBrowser(request, this.env.EDGEPORT_SECRET, url.hostname, session);
    if (!browser) return panelError('pair this browser first: run edgeport pair', 403);
    const now = Date.now();
    this.recentWrites = this.recentWrites.filter((time) => now - time < 60_000);
    if (this.recentWrites.length >= 20) return panelError('slow down', 429);
    this.recentWrites.push(now);
    const body = (await request.json().catch(() => null)) as { text?: unknown; context?: unknown; pair?: unknown; next?: unknown } | null;
    // A paired browser may hand pairing to another device it owns (the QR code
    // for a phone): one use, ten minutes, like `edgeport pair`.
    if (body?.pair === true) {
      const code = randomCode();
      const added = await this.updatePanel(session, (panel) => {
        panel.pairs = panel.pairs.filter((pair) => pair.expires > now).slice(1 - MAX_PAIR_CODES);
        panel.pairs.push({ code, expires: now + PAIR_CODE_TTL_MS });
        return true;
      });
      const next = safeNext(typeof body.next === 'string' ? body.next : null);
      return added ? panelJson({ ok: true, url: `${url.origin}${PAIR_PATH}?code=${code}&next=${encodeURIComponent(next)}` }) : panelError('agent session ended', 409);
    }
    const text = typeof body?.text === 'string' ? cleanText(body.text) : '';
    if (!text) return panelError('empty message', 400);
    const context = cleanContext(body?.context);
    const from = cleanText(accessIdentity(request) ?? 'paired browser');
    const at = new Date(now).toISOString();
    const added = await this.updatePanel(session, (panel) => {
      panel.inbox = panel.inbox.concat({ text, at, from, browser, read: false, ...(context ? { context } : {}) }).slice(-50);
      return true;
    });
    return added ? panelJson({ ok: true }) : panelError('agent session ended', 409);
  }

  private async panelInfo(request: Request, url: URL): Promise<Response> {
    const session = this.agentSession();
    const browser = session && await pairedBrowser(request, this.env.EDGEPORT_SECRET, url.hostname, session);
    const panel = await this.panelState(session);
    return panelJson({
      label: this.label(url, panel?.info),
      agentConnected: Boolean(this.agent()),
      info: panel?.info ?? {},
      messages: panel?.messages ?? [],
      sent: browser
        ? (panel?.inbox ?? []).filter((message) => message.browser === browser).map(({ text, at, read, context }) => ({ text, at, read, element: context?.element?.selector, errors: context?.errors?.length }))
        : [],
      canWrite: Boolean(panel && browser),
    });
  }

  private label(url: URL, info?: AgentInfo): string {
    return info?.label || url.hostname.split('.')[0]!;
  }

  private async acceptAgent(request: Request): Promise<Response> {
    const secret = this.env.EDGEPORT_SECRET;
    const presented = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    if (!secret || !(await sameSecret(presented, secret))) {
      return new Response('unauthorized\n', { status: 401, headers: { [EDGE_HEADER]: EDGEPORT_VERSION } });
    }
    const version = Number(request.headers.get('x-edgeport-version') ?? 1);
    const session = version === 1 ? crypto.randomUUID() : request.headers.get(AGENT_SESSION_HEADER);
    if ((version !== 1 && version !== PROTOCOL_VERSION) || !session || !/^[a-f0-9-]{36}$/.test(session)) {
      return new Response(`edgeport: update the CLI and Worker (edge speaks ${PROTOCOL_VERSION})\n`, { status: 400 });
    }

    const pair = new WebSocketPair();
    await this.ctx.blockConcurrencyWhile(async () => {
      for (const old of this.ctx.getWebSockets('agent')) old.close(1012, 'replaced by a newer agent');
      this.dropAllStreams('agent replaced');

      if (this.env.EDGEPORT_PANEL !== 'off') {
        const panel = await this.ctx.storage.get<PanelState>(PANEL_KEY);
        if (panel?.session !== session) {
          this.recentWrites = [];
          await this.ctx.storage.put(PANEL_KEY, { session, messages: [], inbox: [], pairs: [] } satisfies PanelState);
          await this.ctx.storage.delete(['info', 'messages', 'inbox']);
        }
      }
      this.ctx.acceptWebSocket(pair[1], ['agent']);
      pair[1].serializeAttachment(session);
      await this.ctx.storage.put(OFFLINE_KEY, { fallback: fallbackUrl(request.headers.get(FALLBACK_HEADER)) } satisfies OfflineState);
    });
    if (this.env.EDGEPORT_FIRST_LOAD !== 'off') {
      this.ctx.waitUntil(this.learner.discardLegacyPageBatch().catch(() => {}));
      const warm = await this.learner.warmList();
      if (warm.length && pair[1].readyState === WebSocket.READY_STATE_OPEN) pair[1].send(encode(Frame.Warm, 0, warm));
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private agent(): WebSocket | undefined {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets('agent')) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
      if (pinged === undefined || now - pinged < AGENT_STALE_MS) return ws;
      // Its machine went to sleep without closing the socket.
      try {
        ws.close(1011, 'agent stopped answering');
      } catch {
        // already closed
      }
      this.agentGone(pinged);
    }
    return undefined;
  }

  /** Remembers when the agent was last seen, for the offline page. */
  private agentGone(at = Date.now()): void {
    this.dropAllStreams('agent disconnected');
    this.ctx.waitUntil(
      this.ctx.storage.transaction(async (txn) => {
        const state = (await txn.get<OfflineState>(OFFLINE_KEY)) ?? {};
        if (!state.lastSeen || state.lastSeen < at) await txn.put(OFFLINE_KEY, { ...state, lastSeen: at } satisfies OfflineState);
      }),
    );
  }

  private async offline(request: Request, url: URL): Promise<Response> {
    const [state, panel] = await Promise.all([
      this.ctx.storage.get<OfflineState>(OFFLINE_KEY),
      this.env.EDGEPORT_PANEL === 'off' ? undefined : this.ctx.storage.get<PanelState>(PANEL_KEY),
    ]);
    const html = request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');
    if (!html) {
      return new Response('edgeport: no agent is connected\n', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5', [OFFLINE_HEADER]: '1', [EDGE_HEADER]: EDGEPORT_VERSION },
      });
    }
    return offlinePage({ label: this.label(url, panel?.info), info: panel?.info, ...state });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes('agent')) {
      if (typeof message === 'string' || ws !== this.agent()) return;
      await this.onAgentFrame(ws, message);
      return;
    }
    const attachment = ws.deserializeAttachment() as ClientAttachment | null;
    const agent = this.agent();
    if (!attachment || !agent) {
      ws.close(1011, 'edgeport agent is offline');
      return;
    }
    agent.send(
      typeof message === 'string'
        ? encode(Frame.SocketText, attachment.id, message)
        : encode(Frame.SocketBinary, attachment.id, new Uint8Array(message)),
    );
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.onSocketGone(ws, code, reason);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.onSocketGone(ws, 1011, 'socket error');
  }

  private onSocketGone(ws: WebSocket, code: number, reason: string): void {
    if (this.ctx.getTags(ws).includes('agent')) {
      // A replaced agent closing must not take down its successor's streams.
      const current = this.agent();
      if (!current || current === ws) this.agentGone();
      return;
    }
    const attachment = ws.deserializeAttachment() as ClientAttachment | null;
    if (attachment) this.agent()?.send(encode(Frame.SocketClose, attachment.id, { code, reason }));
    try {
      ws.close(sendableCloseCode(code), reason);
    } catch {
      // already closed
    }
  }

  private async onAgentFrame(ws: WebSocket, data: ArrayBuffer): Promise<void> {
    const { type, id, payload } = decode(data);
    switch (type) {
      case Frame.Info: {
        if (this.env.EDGEPORT_PANEL === 'off' || payload.length > MAX_PANEL_INFO_BYTES) return;
        const session = this.agentSession(ws);
        if (!session) return;
        const info = json<AgentInfo>(payload);
        await this.updatePanel(session, (panel) => {
          panel.info = info;
          return true;
        });
        return;
      }
      case Frame.ResponseHead: {
        const pending = this.requests.get(id);
        if (!pending || pending.headSent) return;
        pending.headSent = true;
        pending.head(json<ResponseHead>(payload));
        return;
      }
      case Frame.ResponseBody: {
        // Copy: the payload is a view into a buffer the runtime may reuse.
        void this.requests.get(id)?.writer?.write(payload.slice()).catch(() => this.abortStream(id));
        return;
      }
      case Frame.ResponseEnd: {
        const pending = this.requests.get(id);
        this.requests.delete(id);
        void pending?.writer?.close().catch(() => {});
        return;
      }
      case Frame.Abort: {
        const pending = this.requests.get(id);
        if (pending) {
          this.requests.delete(id);
          const reason = new Error(text(payload) || 'aborted by agent');
          if (pending.headSent) void pending.writer?.abort(reason).catch(() => {});
          else pending.fail(reason);
        }
        this.opening.get(id)?.fail(new Error(text(payload) || 'origin refused the WebSocket'));
        this.opening.delete(id);
        return;
      }
      case Frame.SocketAccept: {
        this.opening.get(id)?.accept(json<SocketAccept>(payload));
        this.opening.delete(id);
        return;
      }
      case Frame.SocketText:
        this.client(id)?.send(text(payload));
        return;
      case Frame.SocketBinary:
        this.client(id)?.send(payload.slice());
        return;
      case Frame.SocketClose: {
        const { code, reason } = json<SocketClose>(payload);
        try {
          this.client(id)?.close(sendableCloseCode(code), reason ?? '');
        } catch {
          // already closed
        }
        return;
      }
    }
  }

  private client(id: number): WebSocket | undefined {
    return this.ctx.getWebSockets(`client:${id}`)[0];
  }

  private dropAllStreams(reason: string): void {
    for (const [id, pending] of this.requests) {
      if (pending.headSent) void pending.writer?.abort(new Error(reason)).catch(() => {});
      else pending.fail(new Error(reason));
      this.requests.delete(id);
    }
    for (const [id, pending] of this.opening) {
      pending.fail(new Error(reason));
      this.opening.delete(id);
    }
    for (const ws of this.ctx.getWebSockets()) {
      if (!this.ctx.getTags(ws).includes('agent')) {
        try {
          ws.close(1012, reason);
        } catch {
          // already closed
        }
      }
    }
  }

  private abortStream(id: number): void {
    if (!this.requests.delete(id)) return;
    this.agent()?.send(encode(Frame.Abort, id, 'client went away'));
  }

  private newStreamId(): number {
    for (;;) {
      const id = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
      if (!this.requests.has(id) && !this.opening.has(id) && !this.client(id)) return id;
    }
  }

  // ---- plain HTTP ---------------------------------------------------------

  private async relayRequest(request: Request, agent: WebSocket, url: URL): Promise<Response> {
    const firstLoad = this.env.EDGEPORT_FIRST_LOAD !== 'off';
    const id = this.newStreamId();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();

    const head = new Promise<ResponseHead>((resolve, reject) => {
      this.requests.set(id, { head: resolve, fail: reject, writer: writable.getWriter(), headSent: false });
    });

    agent.send(encode(Frame.RequestHead, id, { method: request.method, path: url.pathname + url.search, headers: forwardable(request.headers) }));
    void this.pumpRequestBody(request, agent, id);

    let response: ResponseHead;
    try {
      response = await withTimeout(head, RESPONSE_TIMEOUT_MS, 'origin did not answer in time');
    } catch (error) {
      this.abortStream(id);
      return badGateway(error instanceof Error ? error.message : String(error));
    }

    const headers = new Headers();
    for (const [name, value] of response.headers) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || (lower === 'set-cookie' && edgeCookie(value))) continue;
      headers.append(name, value);
    }
    const bodyless = request.method === 'HEAD' || response.status === 204 || response.status === 304;
    if (bodyless) void readable.cancel().catch(() => {});
    let body: ReadableStream<Uint8Array> | null = bodyless ? null : readable;
    const panel = this.env.EDGEPORT_PANEL !== 'off';
    if (body && (firstLoad || panel) && isHtmlNavigation(request, headers)) {
      const info = panel ? (await this.panelState(this.agentSession(agent)))?.info : undefined;
      body = enhanceHtml(body, firstLoad ? await this.learner.preloadsFor(url) : [], {
        hint: firstLoad,
        extra: panel ? panelScript(this.label(url, info)) : '',
      });
      headers.delete('content-length');
    }
    if (firstLoad && response.status >= 200 && response.status < 300) {
      const setCookie = this.learner.observe(request, url, headers);
      if (setCookie) headers.append('set-cookie', setCookie);
    }
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
      // The origin already compressed what it wanted compressed.
      encodeBody: 'manual',
    });
  }

  private async pumpRequestBody(request: Request, agent: WebSocket, id: number): Promise<void> {
    try {
      if (request.body) {
        const reader = request.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!this.requests.has(id)) return;
          agent.send(encode(Frame.RequestBody, id, value));
        }
      }
      agent.send(encode(Frame.RequestEnd, id));
    } catch {
      this.abortStream(id);
    }
  }

  // ---- browser WebSockets -----------------------------------------------

  private async bridgeSocket(request: Request, agent: WebSocket, url: URL): Promise<Response> {
    const path = url.pathname + url.search;
    if (!isOriginPath(path)) return new Response('invalid origin WebSocket path\n', { status: 400 });
    const id = this.newStreamId();
    const protocols = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);

    const accepted = new Promise<SocketAccept>((resolve, reject) => {
      this.opening.set(id, { accept: resolve, fail: reject });
    });
    agent.send(encode(Frame.SocketOpen, id, { path, headers: forwardable(request.headers, true), protocols }));

    let accept: SocketAccept;
    try {
      accept = await withTimeout(accepted, ACCEPT_TIMEOUT_MS, 'origin did not accept the WebSocket in time');
    } catch (error) {
      this.opening.delete(id);
      agent.send(encode(Frame.SocketClose, id, { code: 1001, reason: 'edge gave up' }));
      return badGateway(error instanceof Error ? error.message : String(error));
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [`client:${id}`]);
    pair[1].serializeAttachment({ id } satisfies ClientAttachment);
    const headers = new Headers();
    if (accept.protocol) headers.set('sec-websocket-protocol', accept.protocol);
    return new Response(null, { status: 101, webSocket: pair[0], headers });
  }
}

// ---- helpers --------------------------------------------------------------

const PANEL_HEADERS = { [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

function panelJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: PANEL_HEADERS });
}

function panelError(error: string, status: number): Response {
  return panelJson({ ok: false, error }, status);
}

function forwardable(headers: Headers, socket = false): HeaderList {
  const list: HeaderList = [];
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || ACCESS_HEADERS.has(lower)) return;
    if (socket && lower.startsWith('sec-websocket-')) return;
    const forwarded = lower === 'cookie' ? value.split(';').map((part) => part.trim()).filter((part) => !edgeCookie(part)).join('; ') : value;
    if (lower !== 'cookie' || forwarded) list.push([name, forwarded]);
  });
  return list;
}

function edgeCookie(value: string): boolean {
  return EDGE_COOKIES.has(value.split('=', 1)[0]!.trim().toLowerCase());
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Only plain https URLs are linked from the public offline page. */
export function fallbackUrl(raw: string | null | undefined): string | undefined {
  if (!raw || raw.length > 2048 || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
}

function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export function offlinePage(state: { label: string; info?: AgentInfo; fallback?: string; lastSeen?: number }, now = Date.now()): Response {
  const lines: string[] = [];
  if (state.lastSeen) lines.push(`Last live ${ago(now - state.lastSeen)}.`);
  const commit = state.info?.commit;
  if (commit) lines.push(`Last commit: <code>${escapeHtml(commit.sha.slice(0, 7))}</code> ${escapeHtml(commit.subject)}`);
  const fallback = state.fallback
    ? `<p><a class="go" href="${escapeHtml(state.fallback)}">Open the last deployed build</a></p><p class="note">It shows pushed commits only, without live reload.</p>`
    : '';
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<title>[${escapeHtml(state.label)}] paused</title><meta name="color-scheme" content="light dark">` +
      '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;padding:1.5rem;box-sizing:border-box}' +
      'main{max-width:30rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.5rem 0;color:color-mix(in srgb,currentColor 70%,transparent)}' +
      'code{font-size:.9em}.go{display:inline-block;margin-top:.75rem;padding:.55rem .95rem;border-radius:.6rem;background:CanvasText;color:Canvas;text-decoration:none;font-weight:500}' +
      '.note{font-size:.875rem}.wait{font-size:.875rem;margin-top:1.5rem}</style>' +
      `<main><h1>${escapeHtml(state.label)} is paused</h1>` +
      '<p>The dev server behind this preview is not running, usually because its machine went to sleep. It comes back here on its own once the agent restarts.</p>' +
      lines.map((line) => `<p>${line}</p>`).join('') +
      fallback +
      '<p class="wait">Checking again every few seconds…</p></main>' +
      // Poll quietly and reload only once the agent is back.
      '<script>setInterval(()=>fetch(location.href,{method:"HEAD",cache:"no-store"}).then(r=>{if(r.headers.get("x-edgeport-offline")!=="1")location.reload()},()=>{}),5000)</script>',
    {
      status: 503,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '5',
        [OFFLINE_HEADER]: '1',
        [EDGE_HEADER]: EDGEPORT_VERSION,
      },
    },
  );
}

function badGateway(message: string): Response {
  return new Response(`edgeport: ${message}\n`, {
    status: 502,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', [EDGE_HEADER]: EDGEPORT_VERSION },
  });
}
