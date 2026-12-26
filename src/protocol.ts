// Wire format shared by the edge Worker and the agent.
//
// Every frame on the agent socket is binary:
//   byte 0      frame type
//   bytes 1..4  stream id (uint32, big endian); 0 for connection-level frames
//   bytes 5..   payload (raw bytes, UTF-8 text or JSON, depending on the type)
//
// One stream carries either one HTTP exchange or one proxied WebSocket.

export const AGENT_PATH = '/_edgeport/connect';
export const PING_TEXT = 'edgeport:ping';
export const PONG_TEXT = 'edgeport:pong';
export const PROTOCOL_VERSION = 2;
/** Why the edge closes an agent's socket when a newer agent takes its hostname. */
export const REPLACED_REASON = 'replaced by a newer agent';
export const AGENT_SESSION_HEADER = 'x-edgeport-session';
/** Optional, agent -> edge: an https URL the offline page links to while no agent is connected. */
export const FALLBACK_HEADER = 'x-edgeport-fallback';
/**
 * Optional, agent -> edge: this agent can batch. An edge that reads batches
 * answers with a BatchOk frame, and the agent sends none before it. So either
 * side may be older than the other, and the protocol version stays.
 */
export const BATCH_HEADER = 'x-edgeport-batch';
/** Package version; the edge reports it so `edgeport doctor` can spot a stale Worker. */
export const EDGEPORT_VERSION = '0.5.0';
/** Header on every response the edge itself produces. */
export const EDGE_HEADER = 'x-edgeport';

export const Frame = {
  // edge -> agent
  RequestHead: 1,
  RequestBody: 2,
  RequestEnd: 3,
  // agent -> edge
  ResponseHead: 4,
  ResponseBody: 5,
  ResponseEnd: 6,
  // either direction: the stream failed or its client went away
  Abort: 7,
  // edge -> agent: a browser opened a WebSocket
  SocketOpen: 8,
  // agent -> edge: the origin accepted it
  SocketAccept: 9,
  // either direction
  SocketText: 10,
  SocketBinary: 11,
  SocketClose: 12,
  // edge -> agent, stream 0: JSON list of paths worth fetching once from the
  // origin right away, so its transform cache is warm before a browser asks
  Warm: 13,
  // agent -> edge, stream 0: JSON AgentInfo for the preview panel
  Info: 14,
  // agent -> edge, stream 0: several frames in one message (joinFrames)
  Batch: 15,
  // edge -> agent, stream 0: this edge reads batches
  BatchOk: 16,
} as const;
export type Frame = (typeof Frame)[keyof typeof Frame];

/** What the agent reports about its checkout, shown in the preview panel. */
export interface AgentInfo {
  label?: string;
  repo?: string;
  branch?: string;
  commit?: { sha: string; subject: string; at?: string; dirty?: boolean };
  pr?: { number: number; title: string; url: string; state: string; draft?: boolean };
  checks?: { name: string; status: string; conclusion?: string | null; url?: string }[];
}

/** Path on the edge that serves the panel's JSON. */
export const INFO_PATH = '/_edgeport/info';
export const QR_PATH = '/_edgeport/qr';

export type HeaderList = [string, string][];

export function isOriginPath(target: string): boolean {
  const path = target.split('?', 1)[0]!;
  return path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') &&
    !target.includes('#') && !/[\u0000-\u0020\u007f]/.test(target);
}

export interface RequestHead {
  method: string;
  /** Path and query, e.g. `/blog?page=2`. */
  path: string;
  headers: HeaderList;
}

export interface ResponseHead {
  status: number;
  statusText?: string;
  headers: HeaderList;
}

export interface SocketOpen {
  path: string;
  headers: HeaderList;
  protocols: string[];
}

export interface SocketAccept {
  protocol?: string;
}

export interface SocketClose {
  code?: number;
  reason?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encode(type: Frame, id: number, payload?: Uint8Array | string | object): Uint8Array<ArrayBuffer> {
  let body: Uint8Array;
  if (payload === undefined) body = new Uint8Array(0);
  else if (payload instanceof Uint8Array) body = payload;
  else if (typeof payload === 'string') body = encoder.encode(payload);
  else body = encoder.encode(JSON.stringify(payload));

  const frame = new Uint8Array(5 + body.byteLength);
  frame[0] = type;
  new DataView(frame.buffer).setUint32(1, id >>> 0, false);
  frame.set(body, 5);
  return frame;
}

export interface DecodedFrame {
  type: Frame;
  id: number;
  payload: Uint8Array;
}

export function decode(data: ArrayBuffer | Uint8Array): DecodedFrame {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 5) throw new Error('edgeport: short frame');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { type: bytes[0] as Frame, id: view.getUint32(1, false), payload: bytes.subarray(5) };
}

/** One Batch frame out of several frames, each after its length (uint32, big endian). */
export function joinFrames(frames: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let size = 5;
  for (const frame of frames) size += 4 + frame.byteLength;
  const batch = new Uint8Array(size);
  const view = new DataView(batch.buffer);
  batch[0] = Frame.Batch;
  let at = 5;
  for (const frame of frames) {
    view.setUint32(at, frame.byteLength, false);
    batch.set(frame, at + 4);
    at += 4 + frame.byteLength;
  }
  return batch;
}

/** The frames in a Batch frame's payload, as views into it. */
export function splitFrames(payload: Uint8Array): Uint8Array[] {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const frames: Uint8Array[] = [];
  for (let at = 0; at < payload.byteLength; ) {
    const size = at + 4 <= payload.byteLength ? view.getUint32(at, false) : Infinity;
    if (at + 4 + size > payload.byteLength) throw new Error('edgeport: short batch');
    frames.push(payload.subarray(at + 4, at + 4 + size));
    at += 4 + size;
  }
  return frames;
}

export function text(payload: Uint8Array): string {
  return decoder.decode(payload);
}

export function json<T>(payload: Uint8Array): T {
  return JSON.parse(decoder.decode(payload)) as T;
}

/** Headers that describe one hop and must not be forwarded. */
export const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'http2-settings',
]);

/** Close codes a peer may not send itself; replace them before forwarding. */
export function sendableCloseCode(code: number | undefined): number {
  if (code === undefined || code === 1005 || code === 1006 || code === 1015) return 1000;
  if (code === 1000 || (code >= 3000 && code <= 4999) || (code >= 1001 && code <= 1014 && code !== 1004)) return code;
  return 1000;
}
