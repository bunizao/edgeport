// edgeport agent: dials the edge over one outbound WebSocket and serves
// every stream it carries from a local origin (your dev server).
//
// Only outbound HTTPS is needed, through an HTTP proxy if HTTPS_PROXY is set,
// so it runs in locked-down sandboxes and cloud dev containers where
// tunnel daemons that need their own ports cannot connect.

import http from 'node:http';
import https from 'node:https';
import {
  AGENT_PATH,
  AGENT_SESSION_HEADER,
  BATCH_HEADER,
  FALLBACK_HEADER,
  Frame,
  HOP_BY_HOP,
  PING_TEXT,
  PROTOCOL_VERSION,
  REPLACED_REASON,
  decode,
  encode,
  isOriginPath,
  joinFrames,
  json,
  sendableCloseCode,
  text,
  type HeaderList,
  type RequestHead,
  type SocketClose,
  type SocketOpen,
} from './protocol';
import { HOST_REFUSED, STATUS_LIMIT, WAITING_HEADER, errorText, explainRefusal, waitingPage } from './origin-help';
import { collectInfo } from './repo-info';
import { openSocket, type SocketLike } from './socket';

export interface AgentOptions {
  /** Public URL of the edge, e.g. `https://dev.example.com`. */
  edge: string;
  /** Shared secret configured on the edge as EDGEPORT_SECRET. */
  secret: string;
  /** Local origin to serve, e.g. `http://127.0.0.1:4321`. */
  origin: string;
  /**
   * Host header to send to the origin. Defaults to the edge's public host, and
   * to the origin's own once the dev server refuses that one.
   */
  hostHeader?: string;
  /** Name shown in the preview panel and tab title; defaults to the hostname's first label. */
  label?: string;
  /** Report git and GitHub status for the preview panel (default true). */
  info?: boolean;
  /** Print a one-time pairing link on the first connection (default true). */
  pair?: boolean;
  /** Session id (UUID); reuse one to keep paired browsers across restarts. Default: a new one. */
  session?: string;
  /** Shown on the edge's offline page while no agent is connected, e.g. the branch's last deployed build. */
  fallback?: string;
  log?: (line: string) => void;
  /** Finds another hostname when a different agent serves this one. Without it the agent stops. */
  relocate?: () => Promise<string>;
  /** Called each time the edge has accepted the agent, with the address it serves. */
  onConnected?: (edge: string) => void;
  /** Called when the agent gives up because another one serves its hostname. */
  onReplaced?: () => void;
}

interface EdgeStatus {
  protocol?: number;
  agentConnected?: boolean;
  yours?: boolean;
}

const INFO_INTERVAL_MS = 30_000;

const PING_INTERVAL_MS = 20_000;
const HIGH_WATER = 4 * 1024 * 1024;

/**
 * Cloudflare counts every message the edge receives, and a small response is
 * three frames. Frames that come within a few milliseconds share one message.
 */
const BATCH_MS = 4;
const BATCH_BYTES = 256 * 1024;

export function originSocketUrl(origin: URL, target: string): URL {
  const query = target.indexOf('?');
  const pathname = query < 0 ? target : target.slice(0, query);
  if (!isOriginPath(target)) throw new Error('invalid origin WebSocket path');
  const url = new URL(origin.origin);
  url.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = pathname;
  url.search = query < 0 ? '' : target.slice(query);
  return url;
}

export class Agent {
  private socket?: SocketLike;
  private stopped = false;
  private attempt = 0;
  private pingTimer?: ReturnType<typeof setInterval>;
  private infoTimer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private paired = false;
  private readonly session: string;
  private requests = new Map<number, http.ClientRequest>();
  private responses = new Map<number, http.IncomingMessage>();
  private sockets = new Map<number, SocketLike>();
  private readonly origin: URL;
  private edge: URL;
  private hostHeader?: string;
  private connectedBefore = false;
  private lastProblem = '';
  private originDown = false;
  private batches = false;
  private queue: Uint8Array<ArrayBuffer>[] = [];
  private queued = 0;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private lastInfo = '';
  private readonly log: (line: string) => void;

  constructor(private readonly options: AgentOptions) {
    this.origin = new URL(options.origin);
    this.edge = new URL(options.edge);
    this.hostHeader = options.hostHeader;
    this.log = options.log ?? ((line) => console.log(line));
    this.session = options.session ?? crypto.randomUUID();
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    clearInterval(this.infoTimer);
    this.socket?.close(1000, 'agent stopping');
    this.resetStreams();
  }

  private connect(): void {
    const url = new URL(AGENT_PATH, this.edge);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';

    let socket: SocketLike;
    let opened = false;
    let problem = '';
    try {
      socket = openSocket(url.toString(), {
        headers: {
          authorization: `Bearer ${this.options.secret}`,
          'x-edgeport-version': String(PROTOCOL_VERSION),
          [AGENT_SESSION_HEADER]: this.session,
          [BATCH_HEADER]: '1',
          ...(this.options.fallback ? { [FALLBACK_HEADER]: this.options.fallback } : {}),
        },
      });
    } catch (error) {
      this.report(errorText(error));
      this.reconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      opened = true;
      this.connectedBefore = true;
      this.lastProblem = '';
      this.attempt = 0;
      this.lastInfo = '';
      this.log(`edgeport: ${this.edge.origin} -> ${this.origin.origin}`);
      this.options.onConnected?.(this.edge.origin);
      if (this.options.pair !== false && !this.paired) {
        void this.printPairLink();
      }
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => socket.send(PING_TEXT), PING_INTERVAL_MS);
      clearInterval(this.infoTimer);
      if (this.options.info !== false) {
        void this.reportInfo();
        this.infoTimer = setInterval(() => void this.reportInfo(), INFO_INTERVAL_MS);
      }
    };
    socket.onmessage = (data) => {
      if (typeof data === 'string') return; // keepalive replies
      try {
        this.onFrame(data);
      } catch (error) {
        this.log(`edgeport: bad frame: ${error instanceof Error ? error.message : error}`);
      }
    };
    socket.onclose = (code, reason) => {
      if (this.socket !== socket) return;
      clearInterval(this.pingTimer);
      clearInterval(this.infoTimer);
      this.resetStreams();
      if (this.stopped) return;
      if (opened) this.log(`edgeport: disconnected (${code}${reason ? ` ${reason}` : ''})`);
      void this.recover(opened, problem || `connection closed (${code})`, reason === REPLACED_REASON);
    };
    socket.onerror = (message) => {
      problem = message;
      if (opened && message) this.log(`edgeport: ${message}`);
    };
  }

  /** Says a problem once, not on every retry. */
  private report(problem: string): void {
    if (problem === this.lastProblem) return;
    this.lastProblem = problem;
    this.log(`edgeport: ${problem}`);
  }

  /**
   * After a lost or refused connection: asks the edge why, then tries again.
   * A hostname serves one agent, so an agent that lost its place to another
   * one moves or stops. Coming back would only throw the other one out.
   */
  private async recover(opened: boolean, problem: string, replaced: boolean): Promise<void> {
    let status: EdgeStatus = {};
    try {
      const response = await fetch(new URL(AGENT_PATH, this.edge), {
        headers: { authorization: `Bearer ${this.options.secret}`, [AGENT_SESSION_HEADER]: this.session },
        redirect: 'manual',
        signal: AbortSignal.timeout(STATUS_LIMIT),
      });
      const refusal = explainRefusal(response, this.edge.host);
      if (refusal) this.report(refusal);
      else {
        status = ((await response.json().catch(() => null)) as EdgeStatus | null) ?? {};
        if (status.protocol && status.protocol !== PROTOCOL_VERSION) this.report(`the Worker at ${this.edge.host} is another version. Run edgeport setup to update it`);
        else if (!opened) this.report(`could not connect: ${problem}`);
      }
    } catch {
      if (!opened) this.report(`cannot reach ${this.edge.host}: ${problem}`);
    }
    if (this.stopped) return;
    // `yours` alone can be this agent's own last connection, which the edge still thinks is open.
    const lost = status.agentConnected && (replaced || status.yours === false);
    if (this.connectedBefore && lost && !(await this.move(status.yours !== false))) return;
    this.reconnect();
  }

  /** Another agent serves this hostname. Returns whether this one found a new place. */
  private async move(sameCheckout: boolean): Promise<boolean> {
    const taken = this.edge.host;
    if (!sameCheckout && this.options.relocate) {
      try {
        const next = new URL(await this.options.relocate());
        if (this.stopped) return false;
        if (next.host !== taken) {
          this.edge = next;
          this.connectedBefore = false;
          this.paired = false;
          this.attempt = 0;
          this.log(`edgeport: another agent serves ${taken} now, moving to ${next.origin}`);
        }
        return true;
      } catch (error) {
        this.log(`edgeport: ${errorText(error)}`);
      }
    }
    if (this.stopped) return false;
    this.log(`edgeport: another agent${sameCheckout ? ' from this folder' : ''} serves ${taken} now, so this one stops`);
    this.stop();
    this.options.onReplaced?.();
    return false;
  }

  private reconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(10_000, 500 * 2 ** this.attempt++);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private resetStreams(): void {
    for (const request of this.requests.values()) request.destroy();
    for (const response of this.responses.values()) response.destroy();
    for (const socket of this.sockets.values()) socket.close(1001, 'edgeport agent reconnecting');
    this.requests.clear();
    this.responses.clear();
    this.sockets.clear();
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.queue = [];
    this.queued = 0;
    this.batches = false;
  }

  private async printPairLink(): Promise<void> {
    try {
      const response = await fetch(new URL(AGENT_PATH, this.edge), {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${this.options.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ pair: true }),
      });
      const { url } = (await response.json()) as { url?: string };
      if (url) {
        this.paired = true;
        this.log(`edgeport: to message the agent from the preview panel, open this once (10 min): ${url}`);
      }
    } catch {
      // older edge, or offline: the panel simply stays read-only
    }
  }

  private async reportInfo(): Promise<void> {
    const info = await collectInfo(this.options.label ?? this.edge.hostname.split('.')[0]);
    // Every message wakes the edge and is stored there: say only what is new.
    const said = JSON.stringify(info);
    if (said === this.lastInfo) return;
    this.lastInfo = said;
    this.send(encode(Frame.Info, 0, info));
  }

  private send(frame: Uint8Array<ArrayBuffer>): void {
    if (!this.batches) {
      this.socket?.send(frame);
      return;
    }
    this.queue.push(frame);
    this.queued += frame.byteLength;
    if (this.queued >= BATCH_BYTES) this.flush();
    else this.flushTimer ??= setTimeout(() => this.flush(), BATCH_MS);
  }

  private flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const frames = this.queue;
    this.queue = [];
    this.queued = 0;
    if (frames.length) this.socket?.send(frames.length === 1 ? frames[0]! : joinFrames(frames));
  }

  /** Bytes on their way to the edge. */
  private get waiting(): number {
    return this.queued + (this.socket?.bufferedAmount ?? 0);
  }

  private onFrame(data: ArrayBuffer): void {
    const { type, id, payload } = decode(data);
    switch (type) {
      case Frame.RequestHead:
        this.startRequest(id, json<RequestHead>(payload));
        return;
      case Frame.RequestBody:
        this.requests.get(id)?.write(Buffer.from(payload));
        return;
      case Frame.RequestEnd:
        this.requests.get(id)?.end();
        return;
      case Frame.Abort:
        this.requests.get(id)?.destroy();
        this.responses.get(id)?.destroy();
        this.requests.delete(id);
        this.responses.delete(id);
        return;
      case Frame.BatchOk:
        this.batches = true;
        return;
      case Frame.Warm:
        void this.warm(json<string[]>(payload));
        return;
      case Frame.SocketOpen:
        this.openOriginSocket(id, json<SocketOpen>(payload));
        return;
      case Frame.SocketText:
        this.sockets.get(id)?.send(text(payload));
        return;
      case Frame.SocketBinary:
        this.sockets.get(id)?.send(payload.slice());
        return;
      case Frame.SocketClose: {
        const { code, reason } = json<SocketClose>(payload);
        const socket = this.sockets.get(id);
        this.sockets.delete(id);
        socket?.close(sendableCloseCode(code), reason ?? '');
        return;
      }
    }
  }

  private originHeaders(headers: HeaderList): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === 'host') continue;
      const existing = out[lower];
      if (existing === undefined) out[lower] = value;
      else out[lower] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    }
    out.host = this.hostHeader ?? this.edge.host;
    out['x-forwarded-host'] ??= this.edge.host;
    out['x-forwarded-proto'] ??= this.edge.protocol.replace(':', '');
    return out;
  }

  private startRequest(id: number, head: RequestHead): void {
    const transport = this.origin.protocol === 'https:' ? https : http;
    const request = transport.request({
      protocol: this.origin.protocol,
      hostname: this.origin.hostname,
      port: this.origin.port || undefined,
      method: head.method,
      path: head.path,
      headers: this.originHeaders(head.headers),
      // Never route the local hop through HTTPS_PROXY.
      agent: false,
    });
    this.requests.set(id, request);

    request.on('response', (response) => {
      this.originDown = false;
      if (response.statusCode === 403 && !this.hostHeader && (head.method === 'GET' || head.method === 'HEAD')) {
        this.checkHostRefused(id, head, response);
        return;
      }
      this.forwardResponse(id, response);
    });
    request.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' && this.requests.has(id)) this.answerOriginDown(id, head);
      else this.failStream(id, `origin unreachable: ${errorText(error)}`);
    });
  }

  /**
   * Vite, Astro and webpack refuse hosts they do not know. Whoever runs this
   * agent wants the preview open, so from then on the origin hears its own name.
   */
  private checkHostRefused(id: number, head: RequestHead, response: http.IncomingMessage): void {
    this.responses.set(id, response);
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = () => {
      response.off('data', read).off('end', settle).off('error', fail);
      if (!this.responses.has(id)) return;
      if (HOST_REFUSED.test(Buffer.concat(chunks).toString('latin1'))) {
        this.responses.delete(id);
        response.destroy();
        this.hostHeader = `localhost${this.origin.port ? `:${this.origin.port}` : ''}`;
        this.log(`edgeport: the dev server refuses ${this.edge.host}, so it gets Host: ${this.hostHeader} from now on (--host-header sets it)`);
        this.startRequest(id, head);
        this.requests.get(id)?.end();
        return;
      }
      this.forwardResponse(id, response, chunks);
    };
    const read = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= 1024) settle();
    };
    const fail = () => this.failStream(id, 'origin response failed');
    response.on('data', read).on('end', settle).on('error', fail);
  }

  /** Nothing listens on the origin's port: a page that comes back by itself instead of a bare error. */
  private answerOriginDown(id: number, head: RequestHead): void {
    this.requests.delete(id);
    if (!this.originDown) this.log(`edgeport: nothing answers at ${this.origin.origin}. Is the dev server running?`);
    this.originDown = true;
    const html = head.method === 'GET' && head.headers.some(([name, value]) => name.toLowerCase() === 'accept' && value.includes('text/html'));
    const body = html ? waitingPage(this.options.label ?? this.edge.hostname.split('.')[0]!, this.origin.host) : `edgeport: nothing answers at ${this.origin.origin}\n`;
    this.send(encode(Frame.ResponseHead, id, {
      status: 502,
      statusText: 'Bad Gateway',
      headers: [
        ['content-type', `text/${html ? 'html' : 'plain'}; charset=utf-8`],
        ['cache-control', 'no-store'],
        [WAITING_HEADER, '1'],
      ],
    }));
    if (head.method !== 'HEAD') this.send(encode(Frame.ResponseBody, id, new TextEncoder().encode(body)));
    this.send(encode(Frame.ResponseEnd, id));
  }

  /** Passes a response on. `read` is what was already taken from it; it may have ended. */
  private forwardResponse(id: number, response: http.IncomingMessage, read: Buffer[] = []): void {
    this.responses.set(id, response);
    const headers: HeaderList = [];
    const raw = response.rawHeaders;
    for (let i = 0; i < raw.length; i += 2) headers.push([raw[i]!, raw[i + 1]!]);
    this.send(encode(Frame.ResponseHead, id, { status: response.statusCode ?? 502, statusText: response.statusMessage, headers }));

    const pass = (chunk: Buffer) => this.send(encode(Frame.ResponseBody, id, new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
    read.forEach(pass);
    response.on('data', (chunk: Buffer) => {
      pass(chunk);
      if (this.waiting > HIGH_WATER) {
        response.pause();
        const wait = setInterval(() => {
          if (this.waiting < HIGH_WATER / 2 || !this.responses.has(id)) {
            clearInterval(wait);
            response.resume();
          }
        }, 25);
      }
    });
    const end = () => {
      if (!this.responses.delete(id)) return;
      this.requests.delete(id);
      this.send(encode(Frame.ResponseEnd, id));
    };
    if (response.readableEnded) end();
    else response.on('end', end);
    response.on('error', () => this.failStream(id, 'origin response failed'));
  }

  /** Fetch each path once from the origin and discard it, a few at a time. */
  private async warm(paths: string[]): Promise<void> {
    const started = Date.now();
    let next = 0;
    let ok = 0;
    const worker = async () => {
      while (next < paths.length && !this.stopped) {
        const path = paths[next++]!;
        const done = await new Promise<boolean>((resolve) => {
          const transport = this.origin.protocol === 'https:' ? https : http;
          const request = transport.request(
            {
              protocol: this.origin.protocol,
              hostname: this.origin.hostname,
              port: this.origin.port || undefined,
              path,
              headers: { host: this.hostHeader ?? this.edge.host, accept: '*/*' },
              agent: false,
            },
            (response) => {
              response.resume();
              response.on('end', () => resolve((response.statusCode ?? 500) < 400));
              response.on('error', () => resolve(false));
            },
          );
          request.on('error', () => resolve(false));
          request.setTimeout(30_000, () => request.destroy());
          request.end();
        });
        if (done) ok++;
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (paths.length) this.log(`edgeport: warmed ${ok}/${paths.length} paths in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }

  private failStream(id: number, message: string): void {
    const pending = this.requests.has(id) || this.responses.has(id);
    this.requests.delete(id);
    this.responses.delete(id);
    if (pending) this.send(encode(Frame.Abort, id, message));
  }

  private openOriginSocket(id: number, open: SocketOpen): void {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.originHeaders(open.headers))) {
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }

    let socket: SocketLike;
    try {
      const url = originSocketUrl(this.origin, open.path);
      socket = openSocket(url.toString(), { headers, protocols: open.protocols, direct: true });
    } catch (error) {
      this.send(encode(Frame.Abort, id, error instanceof Error ? error.message : String(error)));
      return;
    }
    let accepted = false;
    socket.onopen = () => {
      accepted = true;
      this.sockets.set(id, socket);
      this.send(encode(Frame.SocketAccept, id, { protocol: socket.protocol || undefined }));
    };
    socket.onmessage = (data) => {
      if (!this.sockets.has(id)) return;
      this.send(typeof data === 'string' ? encode(Frame.SocketText, id, data) : encode(Frame.SocketBinary, id, new Uint8Array(data)));
    };
    socket.onclose = (code, reason) => {
      if (!accepted) {
        this.send(encode(Frame.Abort, id, `origin refused the WebSocket (${code})`));
        return;
      }
      if (!this.sockets.delete(id)) return;
      this.send(encode(Frame.SocketClose, id, { code, reason }));
    };
  }
}
