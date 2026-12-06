// Cloudflare Access verification for browser traffic.
//
// Cloudflare Access does the sign-in in front of the hostname. The Worker
// then checks the Access JWT on every request as well, so the preview stays
// closed on paths Access does not cover, such as the workers.dev URL or a
// hostname whose Access application was removed by mistake.
//
// Configure with two Worker variables:
//   EDGEPORT_ACCESS_TEAM_DOMAIN  e.g. "myteam.cloudflareaccess.com"
//   EDGEPORT_ACCESS_AUD          the application's Audience (AUD) tag;
//                                several apps: comma-separated
// With neither set, verification is off. The agent endpoint is never
// checked here: the agent authenticates with EDGEPORT_SECRET.

export interface AccessConfig {
  teamDomain: string;
  audiences: string[];
}

export interface AccessSettings {
  EDGEPORT_ACCESS_HOSTS?: string;
  EDGEPORT_ACCESS_TEAM_DOMAIN?: string;
  EDGEPORT_ACCESS_AUD?: string;
}

export interface AccessIdentity {
  email?: string;
  sub?: string;
  /** Service tokens have no email; their client id is in `common_name`. */
  commonName?: string;
}

export type AccessResult = { ok: true; identity: AccessIdentity } | { ok: false; reason: string };

interface Jwk extends JsonWebKey {
  kid?: string;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
}

interface JwtClaims {
  aud?: string | string[];
  iss?: string;
  exp?: number;
  nbf?: number;
  email?: string;
  sub?: string;
  common_name?: string;
}

const CLOCK_SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;
export const ACCESS_COOKIE = 'CF_Authorization';
export const ACCESS_ASSERTION = 'cf-access-jwt-assertion';

export function accessConfig(env: AccessSettings, hostname?: string): AccessConfig | null {
  if (hostname && env.EDGEPORT_ACCESS_HOSTS) {
    const hosts = JSON.parse(env.EDGEPORT_ACCESS_HOSTS) as Record<string, AccessConfig | null>;
    if (Object.hasOwn(hosts, hostname)) {
      const host = hosts[hostname];
      if (host === null) return null;
      if (!host?.teamDomain || !Array.isArray(host.audiences) || !host.audiences.length) {
        throw new Error('edgeport: invalid hostname Access configuration');
      }
      return accessConfig({ EDGEPORT_ACCESS_TEAM_DOMAIN: host.teamDomain, EDGEPORT_ACCESS_AUD: host.audiences.join(',') });
    }
  }
  const teamDomain = env.EDGEPORT_ACCESS_TEAM_DOMAIN?.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const audiences = (env.EDGEPORT_ACCESS_AUD ?? '')
    .split(',')
    .map((aud) => aud.trim())
    .filter(Boolean);
  if (!teamDomain && audiences.length === 0) return null;
  if (!teamDomain || audiences.length === 0) {
    throw new Error('edgeport: set both EDGEPORT_ACCESS_TEAM_DOMAIN and EDGEPORT_ACCESS_AUD, or neither');
  }
  return { teamDomain, audiences };
}

/** Reads the token Access attaches: the header first, then the cookie. */
export function accessToken(request: Request): string | undefined {
  const header = request.headers.get(ACCESS_ASSERTION);
  if (header) return header;
  const cookie = request.headers.get('cookie');
  if (!cookie) return undefined;
  for (const part of cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === ACCESS_COOKIE) return rest.join('=') || undefined;
  }
  return undefined;
}

export class AccessVerifier {
  private keys?: { fetchedAt: number; byKid: Map<string, CryptoKey> };
  private inflight?: Promise<Map<string, CryptoKey>>;

  constructor(
    private readonly config: AccessConfig,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async verify(request: Request): Promise<AccessResult> {
    const token = accessToken(request);
    if (!token) return { ok: false, reason: 'missing Cloudflare Access token' };
    return this.verifyToken(token);
  }

  async verifyToken(token: string): Promise<AccessResult> {
    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed token' };
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

    let header: JwtHeader;
    let claims: JwtClaims;
    let signature: Uint8Array<ArrayBuffer>;
    try {
      header = JSON.parse(decodeText(headerPart)) as JwtHeader;
      claims = JSON.parse(decodeText(payloadPart)) as JwtClaims;
      signature = base64UrlDecode(signaturePart);
    } catch {
      return { ok: false, reason: 'malformed token' };
    }
    if (header.alg !== 'RS256' || !header.kid) return { ok: false, reason: 'unsupported token algorithm' };

    let key = (await this.loadKeys()).get(header.kid);
    if (!key) {
      // Access rotates keys; refetch once for an unknown kid.
      key = (await this.loadKeys(true)).get(header.kid);
      if (!key) return { ok: false, reason: 'unknown signing key' };
    }

    const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed);
    if (!valid) return { ok: false, reason: 'bad signature' };

    const nowS = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < nowS) return { ok: false, reason: 'token expired' };
    if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > nowS) return { ok: false, reason: 'token not yet valid' };
    if (claims.iss !== `https://${this.config.teamDomain}`) return { ok: false, reason: 'wrong issuer' };
    const audiences = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
    if (!audiences.some((aud) => this.config.audiences.includes(aud))) return { ok: false, reason: 'wrong audience' };

    return { ok: true, identity: { email: claims.email, sub: claims.sub, commonName: claims.common_name } };
  }

  private async loadKeys(force = false): Promise<Map<string, CryptoKey>> {
    if (!force && this.keys && this.now() - this.keys.fetchedAt < KEYS_TTL_MS) return this.keys.byKid;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const response = await this.fetcher(`https://${this.config.teamDomain}/cdn-cgi/access/certs`);
        if (!response.ok) throw new Error(`Access certs answered ${response.status}`);
        const { keys = [] } = (await response.json()) as { keys?: Jwk[] };
        const byKid = new Map<string, CryptoKey>();
        for (const jwk of keys) {
          if (!jwk.kid || jwk.kty !== 'RSA') continue;
          const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
          byKid.set(jwk.kid, key);
        }
        this.keys = { fetchedAt: this.now(), byKid };
        return byKid;
      } finally {
        this.inflight = undefined;
      }
    })();
    return this.inflight;
  }
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeText(value: string): string {
  return new TextDecoder().decode(base64UrlDecode(value));
}

export function forbidden(reason: string): Response {
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
      '<title>edgeport: sign-in required</title><body style="font:16px system-ui;margin:3rem auto;max-width:32rem;padding:0 1rem">' +
      '<h1 style="font-size:1.25rem">Sign-in required</h1>' +
      '<p>This preview is protected by Cloudflare Access. Open it through its Access-protected hostname.</p>' +
      `<p style="color:#888;font-size:13px">${reason.replace(/[<&]/g, '')}</p>`,
    { status: 403, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-edgeport': 'access' } },
  );
}
