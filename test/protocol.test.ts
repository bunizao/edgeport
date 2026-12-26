import { describe, expect, test } from 'bun:test';
import { Frame, decode, encode, joinFrames, json, sendableCloseCode, splitFrames, text } from '../src/protocol';
import { proxyFor } from '../src/socket';
import { originSocketUrl } from '../src/agent';

describe('frames', () => {
  test('round-trip binary, text and JSON payloads', () => {
    const bin = decode(encode(Frame.ResponseBody, 0xfffffffe, new Uint8Array([1, 2, 3])));
    expect(bin).toMatchObject({ type: Frame.ResponseBody, id: 0xfffffffe });
    expect([...bin.payload]).toEqual([1, 2, 3]);
    expect(text(decode(encode(Frame.SocketText, 7, 'héllo')).payload)).toBe('héllo');
    expect(json(decode(encode(Frame.RequestHead, 1, { path: '/x' })).payload)).toEqual({ path: '/x' });
    expect(decode(encode(Frame.RequestEnd, 3)).payload.byteLength).toBe(0);
  });

  test('decodes a view into a larger buffer', () => {
    const frame = encode(Frame.Abort, 9, 'gone');
    const padded = new Uint8Array(frame.byteLength + 4);
    padded.set(frame, 2);
    const decoded = decode(padded.subarray(2, 2 + frame.byteLength));
    expect(decoded.id).toBe(9);
    expect(text(decoded.payload)).toBe('gone');
  });

  test('rejects short frames', () => {
    expect(() => decode(new Uint8Array(3))).toThrow();
  });

  test('several frames travel as one and come apart in order', () => {
    const frames = [encode(Frame.ResponseHead, 1, { status: 200 }), encode(Frame.ResponseBody, 1, new Uint8Array(70_000).fill(7)), encode(Frame.ResponseEnd, 1)];
    const batch = decode(joinFrames(frames));
    expect(batch).toMatchObject({ type: Frame.Batch, id: 0 });
    expect(splitFrames(batch.payload).map((frame) => [...frame])).toEqual(frames.map((frame) => [...frame]));
    expect(() => splitFrames(batch.payload.subarray(0, batch.payload.byteLength - 1))).toThrow();
    expect(() => splitFrames(new Uint8Array(2))).toThrow();
  });
});

test('close codes a peer cannot send are replaced', () => {
  expect(sendableCloseCode(1006)).toBe(1000);
  expect(sendableCloseCode(1005)).toBe(1000);
  expect(sendableCloseCode(undefined)).toBe(1000);
  expect(sendableCloseCode(1001)).toBe(1001);
  expect(sendableCloseCode(4001)).toBe(4001);
});

test('proxy selection honours NO_PROXY and loopback', () => {
  const saved = { ...process.env };
  process.env.HTTPS_PROXY = 'http://proxy:8080';
  process.env.NO_PROXY = '.internal.example,localhost';
  expect(proxyFor('wss://dev.example.com/x')).toBe('http://proxy:8080');
  expect(proxyFor('wss://a.internal.example/x')).toBeUndefined();
  expect(proxyFor('ws://127.0.0.1:8787/x')).toBeUndefined();
  process.env = saved;
});

test('panel text drops control and bidi characters', async () => {
  const { cleanText } = await import('../src/worker-text');
  expect(cleanText('  ok‮gnp.exe\u0007 ')).toBe('okgnp.exe');
  expect(cleanText('line\nbreak')).toBe('line\nbreak');
  expect(cleanText('x'.repeat(3000)).length).toBe(2000);
});

test('panel context keeps only known, bounded fields', async () => {
  const { cleanContext } = await import('../src/worker-text');
  expect(cleanContext(null)).toBeUndefined();
  expect(cleanContext({ page: 'https://evil.example/', viewport: '1e9×1', other: 1 })).toBeUndefined();
  const c = cleanContext({ page: '/blog?x=1', viewport: '390×844', element: { selector: 'a.cta', text: 'Go', html: '<a>', extra: 1 }, errors: ['a', '', 'b', 'c', 'd', 'e', 'f'] });
  expect(c).toEqual({ page: '/blog?x=1', viewport: '390×844', element: { selector: 'a.cta', text: 'Go', html: '<a>' }, errors: ['a', 'b', 'c', 'd', 'e'] });
  expect(cleanContext({ element: { selector: 'x'.repeat(1000) } })?.element?.selector.length).toBe(300);
});

test('pairing redirects stay on this host', async () => {
  const { safeNext } = await import('../src/worker-text');
  expect(safeNext('/blog/post?x=1')).toBe('/blog/post?x=1');
  for (const bad of [null, '', '//evil.example', '/\\evil.example', 'https://evil.example', 'javascript:alert(1)', '/a b']) expect(safeNext(bad)).toBe('/');
});

test('QR matrix has the right size and finder patterns', async () => {
  const { qrMatrix, qrSvg } = await import('../src/qr');
  expect(qrMatrix('hi').length).toBe(21);
  expect(qrMatrix('https://feature-x-dev.example.com/').length).toBe(29);
  const m = qrMatrix('x'.repeat(200));
  expect(m.length).toBe(57);
  for (const [x, y] of [[0, 0], [m.length - 7, 0], [0, m.length - 7]] as [number, number][]) {
    expect(m[y]![x]).toBe(true);
    expect(m[y + 1]![x + 1]).toBe(false);
    expect(m[y + 3]![x + 3]).toBe(true);
  }
  expect(() => qrMatrix('x'.repeat(300))).toThrow();
  expect(qrSvg('hi')).toStartWith('<svg');
});

test('WebSocket paths stay on the configured origin', () => {
  const origin = new URL('https://origin.example.invalid:8443/base');
  expect(originSocketUrl(origin, '/hmr?file=a%2Fb').href).toBe('wss://origin.example.invalid:8443/hmr?file=a%2Fb');
  for (const path of ['relative', '//', '/\\invalid', '/path#fragment', '/path\t']) {
    expect(() => originSocketUrl(origin, path)).toThrow('invalid origin WebSocket path');
  }
});
