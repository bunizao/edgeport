import { describe, expect, test } from 'bun:test';
import { Frame, decode, encode, json, sendableCloseCode, text } from '../src/protocol';
import { proxyFor } from '../src/socket';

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
