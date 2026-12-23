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
  FALLBACK_HEADER,
  Frame,
  HOP_BY_HOP,
  PING_TEXT,
  PROTOCOL_VERSION,
  decode,
  encode,
  isOriginPath,
  json,
  sendableCloseCode,
  text,
  type HeaderList,
  type RequestHead,
  type SocketClose,
  type SocketOpen,
} from './protocol';
import { collectInfo } from './repo-info';
import { openSocket, type SocketLike } from './socket';

export interface AgentOptions {
  /** Public URL of the edge, e.g. `https://dev.example.com`. */
  edge: string;
  /** Shared secret configured on the edge as EDGEPORT_SECRET. */
  secret: string;
  /** Local origin to serve, e.g. `http://127.0.0.1:4321`. */
  origin: string;
  /** Host header to send to the origin. Defaults to the edge's public host. */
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
}

const INFO_INTERVAL_MS = 30_000;

const PING_INTERVAL_MS = 20_000;
const HIGH_WATER = 4 * 1024 * 1024;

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
  private paired = false;
  private readonly session: string;
  private requests = new Map<number, http.ClientRequest>();
  private responses = new Map<number, http.IncomingMessage>();
  private sockets = new Map<number, SocketLike>();
  private readonly origin: URL;
  private readonly edge: URL;
  private readonly log: (line: string) => void;

  constructor(private readonly options: AgentOptions) {
    this.origin = new URL(options.origin);
    this.edge = new URL(options.edge);
    this.log = options.log ?? ((line) => console.log(line));
    this.session = options.session ?? crypto.randomUUID();
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.pingTimer);
    clearInterval(this.infoTimer);
    this.socket?.close(1000, 'agent stopping');
    this.resetStreams();
  }

  private connect(): void {
    const url = new URL(AGENT_PATH, this.edge);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';

    let socket: SocketLike;
    try {
      socket = openSocket(url.toString(), {
        headers: {
          authorization: `Bearer ${this.options.secret}`,
          'x-edgeport-version': String(PROTOCOL_VERSION),
          [AGENT_SESSION_HEADER]: this.session,
          ...(this.options.fallback ? { [FALLBACK_HEADER]: this.options.fallback } : {}),
        },
      });
    } catch (error) {
      this.log(`edgeport: ${error instanceof Error ? error.message : error}`);
      this.reconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      this.attempt = 0;
      this.log(`edgeport: ${this.edge.origin} -> ${this.origin.origin}`);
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
      this.log(`edgeport: disconnected (${code}${reason ? ` ${reason}` : ''})`);
      if (code === 1008 || reason === 'unauthorized') {
        this.log('edgeport: the edge rejected the secret');
      }
      this.reconnect();
    };
    socket.onerror = (message) => {
      if (message) this.log(`edgeport: ${message}`);
    };
  }

  private reconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(10_000, 500 * 2 ** this.attempt++);
    setTimeout(() => this.connect(), delay);
  }

  private resetStreams(): void {
    for (const request of this.requests.values()) request.destroy();
    for (const response of this.responses.values()) response.destroy();
    for (const socket of this.sockets.values()) socket.close(1001, 'edgeport agent reconnecting');
    this.requests.clear();
    this.responses.clear();
    this.sockets.clear();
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
    this.send(encode(Frame.Info, 0, info));
  }

  private send(frame: Uint8Array<ArrayBuffer>): void {
    this.socket?.send(frame);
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
    out.host = this.options.hostHeader ?? this.edge.host;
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
      this.responses.set(id, response);
      const headers: HeaderList = [];
      const raw = response.rawHeaders;
      for (let i = 0; i < raw.length; i += 2) headers.push([raw[i]!, raw[i + 1]!]);
      this.send(encode(Frame.ResponseHead, id, { status: response.statusCode ?? 502, statusText: response.statusMessage, headers }));

      response.on('data', (chunk: Buffer) => {
        this.send(encode(Frame.ResponseBody, id, new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
        if ((this.socket?.bufferedAmount ?? 0) > HIGH_WATER) {
          response.pause();
          const wait = setInterval(() => {
            if ((this.socket?.bufferedAmount ?? 0) < HIGH_WATER / 2 || !this.responses.has(id)) {
              clearInterval(wait);
              response.resume();
            }
          }, 25);
        }
      });
      response.on('end', () => {
        if (!this.responses.delete(id)) return;
        this.requests.delete(id);
        this.send(encode(Frame.ResponseEnd, id));
      });
      response.on('error', () => this.failStream(id, 'origin response failed'));
    });
    request.on('error', (error) => this.failStream(id, `origin unreachable: ${error.message}`));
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
              headers: { host: this.options.hostHeader ?? this.edge.host, accept: '*/*' },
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
