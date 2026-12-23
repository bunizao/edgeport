// A small WebSocket client wrapper that can send custom headers and go
// through HTTPS_PROXY on both Bun (native) and Node (undici).

export interface SocketLike {
  readonly protocol: string;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
  onopen?: () => void;
  onmessage?: (data: string | ArrayBuffer) => void;
  onclose?: (code: number, reason: string) => void;
  onerror?: (message: string) => void;
}

export interface OpenOptions {
  headers?: Record<string, string>;
  protocols?: string[];
  /** Connect directly even when a proxy is configured (local origins). */
  direct?: boolean;
}

declare const Bun: unknown;
const isBun = typeof Bun !== 'undefined';

type NodeWebSocketCtor = new (url: string, init: { headers?: Record<string, string>; protocols?: string[]; dispatcher?: unknown }) => WebSocket;
let nodeWebSocket: NodeWebSocketCtor | undefined;
let nodeProxyDispatcher: unknown;
let nodeDirectDispatcher: unknown;

/** Must be awaited once before openSocket on Node. A no-op on Bun. */
export async function prepareSockets(): Promise<void> {
  if (isBun || nodeWebSocket) return;
  const undici = (await import('undici')) as unknown as {
    Agent: new () => unknown;
    WebSocket: NodeWebSocketCtor;
    EnvHttpProxyAgent: new () => unknown;
    setGlobalDispatcher: (dispatcher: unknown) => void;
  };
  nodeWebSocket = undici.WebSocket;
  nodeProxyDispatcher = new undici.EnvHttpProxyAgent();
  nodeDirectDispatcher = new undici.Agent();
  // Node's fetch ignores HTTPS_PROXY by default; setup and doctor need it.
  if (process.env.HTTPS_PROXY ?? process.env.https_proxy) undici.setGlobalDispatcher(nodeProxyDispatcher);
}

export function proxyFor(url: string): string | undefined {
  const target = new URL(url);
  const secure = target.protocol === 'wss:' || target.protocol === 'https:';
  const proxy = secure
    ? process.env.HTTPS_PROXY ?? process.env.https_proxy
    : process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (!proxy) return undefined;
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return undefined;
  for (const entry of noProxy) {
    if (entry === '*') return undefined;
    const bare = entry.replace(/^\*?\./, '').replace(/:\d+$/, '');
    if (host === bare || host.endsWith(`.${bare}`)) return undefined;
  }
  return proxy;
}

export function openSocket(url: string, options: OpenOptions = {}): SocketLike {
  let ws: WebSocket;
  const proxy = options.direct ? undefined : proxyFor(url);
  if (isBun) {
    const init: Record<string, unknown> = { headers: options.headers };
    if (options.protocols?.length) init.protocols = options.protocols;
    if (proxy) init.proxy = proxy;
    ws = new WebSocket(url, init as unknown as string[]);
  } else {
    if (!nodeWebSocket) throw new Error('call prepareSockets() before openSocket() on Node');
    ws = new nodeWebSocket(url, {
      headers: options.headers,
      protocols: options.protocols,
      dispatcher: proxy ? nodeProxyDispatcher : nodeDirectDispatcher,
    });
  }
  ws.binaryType = 'arraybuffer';

  const wrapper: SocketLike = {
    get protocol() {
      return ws.protocol;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    send(data) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close(code, reason) {
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) return;
      try {
        ws.close(code, reason);
      } catch {
        ws.close();
      }
    },
  };
  ws.addEventListener('open', () => wrapper.onopen?.());
  ws.addEventListener('message', (event) => {
    const data = event.data as unknown;
    if (typeof data === 'string') wrapper.onmessage?.(data);
    else if (data instanceof ArrayBuffer) wrapper.onmessage?.(data);
    else if (ArrayBuffer.isView(data)) wrapper.onmessage?.(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  });
  ws.addEventListener('close', (event) => wrapper.onclose?.(event.code, event.reason));
  ws.addEventListener('error', (event) => wrapper.onerror?.((event as ErrorEvent).message ?? ''));
  return wrapper;
}
