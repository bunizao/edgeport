import { beforeAll, describe, expect, test } from 'bun:test';
import { AccessVerifier, accessConfig, accessToken } from '../src/access';

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'aud-123';
let privateKey: CryptoKey;
let jwks: { keys: JsonWebKey[] };
let certFetches = 0;

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes).toString('base64url');

async function sign(claims: Record<string, unknown>, kid = 'k1', key = privateKey): Promise<string> {
  const head = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

const fetcher = (async (url: string) => {
  certFetches++;
  expect(url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
  return Response.json(jwks);
}) as unknown as typeof fetch;

const now = () => 1_800_000_000_000;
const nowS = 1_800_000_000;
const good = { aud: [AUD], iss: `https://${TEAM}`, exp: nowS + 600, nbf: nowS - 10, email: 'me@example.com', sub: 'u1' };

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  privateKey = pair.privateKey;
  jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' } as JsonWebKey] };
});

describe('AccessVerifier', () => {
  const verifier = () => new AccessVerifier({ teamDomain: TEAM, audiences: [AUD] }, fetcher, now);

  test('accepts a valid token and returns the identity', async () => {
    const result = await verifier().verifyToken(await sign(good));
    expect(result).toEqual({ ok: true, identity: { email: 'me@example.com', sub: 'u1', commonName: undefined } });
  });

  test('rejects wrong audience, issuer, expiry and signature', async () => {
    const v = verifier();
    expect(await v.verifyToken(await sign({ ...good, aud: ['other'] }))).toMatchObject({ ok: false, reason: 'wrong audience' });
    expect(await v.verifyToken(await sign({ ...good, iss: 'https://evil.cloudflareaccess.com' }))).toMatchObject({ ok: false, reason: 'wrong issuer' });
    expect(await v.verifyToken(await sign({ ...good, exp: nowS - 3600 }))).toMatchObject({ ok: false, reason: 'token expired' });
    const token = await sign(good);
    const tampered = token.replace(/\.[^.]+\./, `.${b64url(JSON.stringify({ ...good, email: 'evil@example.com' }))}.`);
    expect(await v.verifyToken(tampered)).toMatchObject({ ok: false, reason: 'bad signature' });
    expect(await v.verifyToken('not-a-jwt')).toMatchObject({ ok: false });
  });

  test('refetches keys once for an unknown kid, then rejects', async () => {
    const v = verifier();
    await v.verifyToken(await sign(good));
    const before = certFetches;
    expect(await v.verifyToken(await sign(good, 'rotated'))).toMatchObject({ ok: false, reason: 'unknown signing key' });
    expect(certFetches).toBe(before + 1);
  });

  test('accepts a string aud and caches keys', async () => {
    const v = verifier();
    const before = certFetches;
    expect((await v.verifyToken(await sign({ ...good, aud: AUD }))).ok).toBe(true);
    expect((await v.verifyToken(await sign(good))).ok).toBe(true);
    expect(certFetches).toBe(before + 1);
  });
});

test('token comes from the header, then the CF_Authorization cookie', () => {
  expect(accessToken(new Request('https://x/', { headers: { 'cf-access-jwt-assertion': 'h' } }))).toBe('h');
  expect(accessToken(new Request('https://x/', { headers: { cookie: 'a=1; CF_Authorization=c.d.e' } }))).toBe('c.d.e');
  expect(accessToken(new Request('https://x/'))).toBeUndefined();
});

test('config is off without variables and must be complete', () => {
  expect(accessConfig({})).toBeNull();
  expect(accessConfig({ EDGEPORT_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com/', EDGEPORT_ACCESS_AUD: 'a, b' })).toEqual({
    teamDomain: 'team.cloudflareaccess.com',
    audiences: ['a', 'b'],
  });
  expect(() => accessConfig({ EDGEPORT_ACCESS_AUD: 'a' })).toThrow();
});

test('per-host Access audiences preserve the legacy fallback', async () => {
  const settings = {
    EDGEPORT_ACCESS_HOSTS: JSON.stringify({
      'private.example.invalid': { teamDomain: TEAM, audiences: [AUD] },
      'public.example.invalid': null,
      'other.example.invalid': { teamDomain: TEAM, audiences: ['other-audience'] },
    }),
    EDGEPORT_ACCESS_TEAM_DOMAIN: TEAM,
    EDGEPORT_ACCESS_AUD: 'legacy',
  };
  const privateHost = new AccessVerifier(accessConfig(settings, 'private.example.invalid')!, fetcher, now);
  const otherHost = new AccessVerifier(accessConfig(settings, 'other.example.invalid')!, fetcher, now);
  const token = await sign(good);
  expect((await privateHost.verifyToken(token)).ok).toBe(true);
  expect(await otherHost.verifyToken(token)).toMatchObject({ ok: false, reason: 'wrong audience' });
  expect(accessConfig(settings, 'public.example.invalid')).toBeNull();
  expect(accessConfig(settings, 'legacy.example.invalid')?.audiences).toEqual(['legacy']);
});
