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
  json,
  sendableCloseCode,
  text,
  type HeaderList,
  type ResponseHead,
  type SocketAccept,
  type SocketClose,
} from './protocol';
import { PreloadLearner, enhanceHtml, isHtmlNavigation } from './first-load';
import { panelScript } from './panel';
import { PAIR_CODE_TTL_MS, PAIR_COOKIE, PAIR_PATH, accessIdentity, isPaired, pairCookie, randomCode, sameOriginWrite } from './pairing';
import { ACCESS_ASSERTION, ACCESS_COOKIE, AccessVerifier, accessConfig, forbidden } from './access';

export interface Env {
  EDGEPORT: DurableObjectNamespace<Relay>;
  /** Shared secret the agent presents as `Authorization: Bearer <secret>`. */
  EDGEPORT_SECRET: string;
  /** Set to "off" to leave HTML untouched (no learned preloads, no loading hint). */
  EDGEPORT_FIRST_LOAD?: string;
  EDGEPORT_PANEL?: string;
  /** Cloudflare Access team domain, e.g. "myteam.cloudflareaccess.com". */
  EDGEPORT_ACCESS_TEAM_DOMAIN?: string;
  /** Access application Audience (AUD) tag(s), comma-separated. */
  EDGEPORT_ACCESS_AUD?: string;
}

const ACCEPT_TIMEOUT_MS = 15_000;
const RESPONSE_TIMEOUT_MS = 100_000;

/** Identity headers the edge sets after Access verification; never trusted from clients. */
const IDENTITY_HEADERS = ['x-edgeport-access-email', 'x-edgeport-access-sub', 'x-edgeport-access-common-name'];
const ACCESS_HEADERS = new Set([ACCESS_ASSERTION, 'cf-access-client-id', 'cf-access-client-secret']);
const EDGE_COOKIES = new Set([PAIR_COOKIE.toLowerCase(), ACCESS_COOKIE.toLowerCase()]);

let verifier: { key: string; instance: AccessVerifier } | undefined;

function accessVerifier(env: Env): AccessVerifier | null {
  const config = accessConfig(env);
  if (!config) return null;
  const key = `${config.teamDomain}|${config.audiences.join(',')}`;
  if (verifier?.key !== key) verifier = { key, instance: new AccessVerifier(config) };
  return verifier.instance;
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const name of IDENTITY_HEADERS) headers.delete(name);

    const access = url.pathname === AGENT_PATH ? null : accessVerifier(env);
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
  read: boolean;
  context?: PanelContext;
}

interface ClientAttachment {
  id: number;
}

export class Relay extends DurableObject<Env> {
  private requests = new Map<number, PendingRequest>();
  private opening = new Map<number, PendingSocket>();
  private learner: PreloadLearner;
  private info?: AgentInfo;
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
      if (!upgrade) return this.status(request);
      return this.acceptAgent(request);
    }
    if (url.pathname === INFO_PATH) return request.method === 'POST' ? this.postFromPanel(request, url) : this.panelInfo(request, url);
    if (url.pathname === PAIR_PATH) return this.redeemPair(url);
    if (url.pathname === QR_PATH) return this.qr(url);

    const agent = this.agent();
    if (!agent) return offline();

    return upgrade ? this.bridgeSocket(request, agent, url) : this.relayRequest(request, agent, url);
  }

  // ---- agent connection -------------------------------------------------

  /** GET on the agent path: identifies the edge; with the secret, reports its state as JSON. */
  private async status(request: Request): Promise<Response> {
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
        access: Boolean(this.env.EDGEPORT_ACCESS_TEAM_DOMAIN && this.env.EDGEPORT_ACCESS_AUD),
        firstLoad: this.env.EDGEPORT_FIRST_LOAD !== 'off',
        panel: this.env.EDGEPORT_PANEL !== 'off',
      },
      { headers: { [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store' } },
    );
  }

  // ---- preview panel -----------------------------------------------------

  /**
   * POST on the agent path with the secret, from the agent's machine:
   * `{ "say": "..." }` posts to the panel, `{ "pair": true }` mints a one-time
   * pairing link, `{ "inbox": { "wait": 20 } }` returns unread panel messages.
   */
  private async agentPost(request: Request, url: URL): Promise<Response> {
    const secret = this.env.EDGEPORT_SECRET;
    const presented = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    const headers = { [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store' };
    if (!secret || !(await sameSecret(presented, secret))) {
      return Response.json({ ok: false, error: 'secret mismatch' }, { status: 401, headers });
    }
    const body = (await request.json().catch(() => ({}))) as { say?: unknown; pair?: unknown; inbox?: { wait?: unknown } };

    if (typeof body.say === 'string') {
      const text = cleanText(body.say);
      if (!text) return Response.json({ ok: false, error: 'empty message' }, { status: 400, headers });
      const messages = ((await this.ctx.storage.get<Message[]>('messages')) ?? []).concat({ text, at: new Date().toISOString() }).slice(-30);
      await this.ctx.storage.put('messages', messages);
      return Response.json({ ok: true }, { headers });
    }

    if (body.pair) {
      const code = randomCode();
      await this.ctx.storage.put(`pair:${code}`, Date.now() + PAIR_CODE_TTL_MS);
      return Response.json({ ok: true, url: `${url.origin}${PAIR_PATH}?code=${code}`, expiresInSeconds: PAIR_CODE_TTL_MS / 1000 }, { headers });
    }

    if (body.inbox) {
      const wait = Math.min(25, Math.max(0, Number(body.inbox.wait) || 0));
      const deadline = Date.now() + wait * 1000;
      for (;;) {
        const inbox = (await this.ctx.storage.get<InboxMessage[]>('inbox')) ?? [];
        const unread = inbox.filter((m) => !m.read);
        if (unread.length || Date.now() >= deadline) {
          if (unread.length) await this.ctx.storage.put('inbox', inbox.map((m) => ({ ...m, read: true })));
          return Response.json({ ok: true, messages: unread.map(({ text, at, from, context }) => ({ text, at, from, ...(context ? { context } : {}) })) }, { headers });
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    return Response.json({ ok: false, error: 'expected say, pair or inbox' }, { status: 400, headers });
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
    const code = url.searchParams.get('code') ?? '';
    const key = `pair:${code}`;
    const expires = code ? await this.ctx.storage.get<number>(key) : undefined;
    if (code) await this.ctx.storage.delete(key);
    const secret = this.env.EDGEPORT_SECRET;
    if (!expires || expires < Date.now() || !secret) {
      return new Response('This pairing link has expired or was already used. Run edgeport pair again.\n', {
        status: 410,
        headers: { 'content-type': 'text/plain; charset=utf-8', [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store' },
      });
    }
    return new Response(null, {
      status: 303,
      headers: { location: safeNext(url.searchParams.get('next')), 'set-cookie': await pairCookie(secret, url.hostname), [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    });
  }

  private async canWrite(request: Request, url: URL): Promise<string | undefined> {
    const identity = accessIdentity(request);
    if (identity) return identity;
    return (await isPaired(request, this.env.EDGEPORT_SECRET, url.hostname)) ? 'paired browser' : undefined;
  }

  /** The panel's composer: owner only, same origin, rate limited. */
  private async postFromPanel(request: Request, url: URL): Promise<Response> {
    const headers = { [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store' };
    if (!sameOriginWrite(request, url)) return Response.json({ ok: false, error: 'cross-origin' }, { status: 403, headers });
    const from = await this.canWrite(request, url);
    if (!from) return Response.json({ ok: false, error: 'pair this browser first: run edgeport pair' }, { status: 403, headers });
    const now = Date.now();
    this.recentWrites = this.recentWrites.filter((t) => now - t < 60_000);
    if (this.recentWrites.length >= 20) return Response.json({ ok: false, error: 'slow down' }, { status: 429, headers });
    this.recentWrites.push(now);
    const body = (await request.json().catch(() => ({}))) as { text?: unknown; context?: unknown; pair?: unknown; next?: unknown };
    // A paired browser may hand pairing to another device it owns (the QR code
    // for a phone): one use, ten minutes, like `edgeport pair`.
    if (body.pair) {
      const code = randomCode();
      await this.ctx.storage.put(`pair:${code}`, Date.now() + PAIR_CODE_TTL_MS);
      const next = safeNext(typeof body.next === 'string' ? body.next : null);
      return Response.json({ ok: true, url: `${url.origin}${PAIR_PATH}?code=${code}&next=${encodeURIComponent(next)}` }, { headers });
    }
    const text = typeof body.text === 'string' ? cleanText(body.text) : '';
    if (!text) return Response.json({ ok: false, error: 'empty message' }, { status: 400, headers });
    const context = cleanContext(body.context);
    const message: InboxMessage = { text, at: new Date(now).toISOString(), from, read: false, ...(context ? { context } : {}) };
    const inbox = ((await this.ctx.storage.get<InboxMessage[]>('inbox')) ?? []).concat(message).slice(-50);
    await this.ctx.storage.put('inbox', inbox);
    return Response.json({ ok: true }, { headers });
  }

  private async panelInfo(request: Request, url: URL): Promise<Response> {
    const [info, messages, inbox, writer] = await Promise.all([
      this.ctx.storage.get<AgentInfo>('info'),
      this.ctx.storage.get<Message[]>('messages'),
      this.ctx.storage.get<InboxMessage[]>('inbox'),
      this.canWrite(request, url),
    ]);
    return Response.json(
      {
        label: this.label(url, info),
        agentConnected: Boolean(this.agent()),
        info: info ?? {},
        messages: messages ?? [],
        // What the owner sent is shown back only to the owner.
        sent: writer ? (inbox ?? []).map(({ text, at, read, context }) => ({ text, at, read, element: context?.element?.selector, errors: context?.errors?.length })) : [],
        canWrite: Boolean(writer),
      },
      { headers: { [EDGE_HEADER]: EDGEPORT_VERSION, 'cache-control': 'no-store' } },
    );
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
    const version = Number(request.headers.get('x-edgeport-version') ?? PROTOCOL_VERSION);
    if (version !== PROTOCOL_VERSION) {
      return new Response(`edgeport protocol ${version} is not supported (edge speaks ${PROTOCOL_VERSION})\n`, { status: 400 });
    }

    // A new agent replaces the old one; whatever it was carrying is lost.
    for (const old of this.ctx.getWebSockets('agent')) old.close(1012, 'replaced by a newer agent');
    this.dropAllStreams('agent replaced');

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ['agent']);
    if (this.env.EDGEPORT_FIRST_LOAD !== 'off') {
      const warm = await this.learner.warmList();
      if (warm.length) pair[1].send(encode(Frame.Warm, 0, warm));
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private agent(): WebSocket | undefined {
    return this.ctx.getWebSockets('agent').find((ws) => ws.readyState === WebSocket.READY_STATE_OPEN);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes('agent')) {
      if (typeof message === 'string') return; // only keepalives arrive as text
      this.onAgentFrame(message);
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
      if (!current || current === ws) this.dropAllStreams('agent disconnected');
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

  private onAgentFrame(data: ArrayBuffer): void {
    const { type, id, payload } = decode(data);
    switch (type) {
      case Frame.Info: {
        const info = JSON.parse(new TextDecoder().decode(payload)) as AgentInfo;
        this.info = info;
        void this.ctx.storage.put('info', info);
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
    const setCookie = firstLoad ? this.learner.observe(request, url) : undefined;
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
      const info = this.info ?? (await this.ctx.storage.get<AgentInfo>('info'));
      body = enhanceHtml(body, firstLoad ? await this.learner.preloadsFor(url) : [], {
        hint: firstLoad,
        extra: panel ? panelScript(this.label(url, info)) : '',
      });
      headers.delete('content-length');
    }
    if (setCookie) headers.append('set-cookie', setCookie);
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
    const id = this.newStreamId();
    const protocols = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);

    const accepted = new Promise<SocketAccept>((resolve, reject) => {
      this.opening.set(id, { accept: resolve, fail: reject });
    });
    agent.send(encode(Frame.SocketOpen, id, { path: url.pathname + url.search, headers: forwardable(request.headers, true), protocols }));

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

function offline(): Response {
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
      '<title>edgeport: offline</title><body style="font:16px system-ui;margin:3rem auto;max-width:32rem;padding:0 1rem">' +
      '<h1 style="font-size:1.25rem">No agent is connected</h1>' +
      '<p>Start <code>edgeport</code> next to your dev server, then reload.</p>' +
      '<script>setTimeout(()=>location.reload(),3000)</script>',
    { status: 502, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', [EDGE_HEADER]: EDGEPORT_VERSION } },
  );
}

function badGateway(message: string): Response {
  return new Response(`edgeport: ${message}\n`, {
    status: 502,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', [EDGE_HEADER]: EDGEPORT_VERSION },
  });
}
