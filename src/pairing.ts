// Who may message the agent from the preview panel.
//
// The panel's composer turns text into instructions for a coding agent, so
// only the owner may use it. A browser qualifies when Cloudflare Access
// verified its user (the Worker strips client-sent identity headers and sets
// them only after checking the JWT), or when it holds a pairing cookie. A
// pairing cookie comes from a one-time link that only the agent's machine can
// mint (`edgeport pair`, authenticated with EDGEPORT_SECRET); it is HttpOnly,
// Secure, SameSite=Strict, bound to the hostname and signed with the secret,
// so rotating the secret unpairs every browser.

export const PAIR_COOKIE = '__edgeport_pair';
export const PAIR_PATH = '/_edgeport/pair';
export const PAIR_CODE_TTL_MS = 10 * 60_000;
export const PAIR_COOKIE_TTL_S = 30 * 24 * 3600;

const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomCode(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(18)));
}

async function sign(secret: string, host: string, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(`edgeport-pair|${host}|${exp}`)));
}

export async function pairCookie(secret: string, host: string, now = Date.now()): Promise<string> {
  const exp = Math.floor(now / 1000) + PAIR_COOKIE_TTL_S;
  const value = `${exp}.${await sign(secret, host, exp)}`;
  return `${PAIR_COOKIE}=${value}; Path=/; Max-Age=${PAIR_COOKIE_TTL_S}; HttpOnly; Secure; SameSite=Strict`;
}

export function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

export async function isPaired(request: Request, secret: string | undefined, host: string, now = Date.now()): Promise<boolean> {
  const value = readCookie(request, PAIR_COOKIE);
  if (!secret || !value) return false;
  const [expText, sig] = value.split('.');
  const exp = Number(expText);
  if (!sig || !Number.isFinite(exp) || exp * 1000 < now) return false;
  const expected = await sign(secret, host, exp);
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(sig)), crypto.subtle.digest('SHA-256', enc.encode(expected))]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** The Access identity the Worker verified for this request, if any. */
export function accessIdentity(request: Request): string | undefined {
  return request.headers.get('x-edgeport-access-email') ?? request.headers.get('x-edgeport-access-common-name') ?? undefined;
}

/** A browser write must come from the preview's own origin, with the panel's header (forces a CORS preflight elsewhere). */
export function sameOriginWrite(request: Request, url: URL): boolean {
  return request.headers.get('origin') === url.origin && request.headers.get('x-edgeport-panel') === '1';
}
