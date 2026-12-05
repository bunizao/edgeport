import { describe, expect, test } from 'bun:test';
import { INBOX_RATE, acceptPanelMessage, cleanText, composeState, takeUnread, type InboxMessage } from '../src/inbox';

const ORIGIN = 'https://dev.example.com';

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/_edgeport/inbox`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-edgeport-panel': '1',
      'x-edgeport-access-email': 'me@example.com',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('acceptPanelMessage', () => {
  test('accepts a message from a verified person and records who sent it', async () => {
    const result = await acceptPanelMessage(post({ text: '  make the header sticky  ' }), { accessOn: true, inbox: [] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message).toMatchObject({ text: 'make the header sticky', from: 'me@example.com' });
  });

  test('refuses everything when Access is off', async () => {
    const result = await acceptPanelMessage(post({ text: 'hi' }), { accessOn: false, inbox: [] });
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  test('refuses a request without a verified email', async () => {
    const result = await acceptPanelMessage(post({ text: 'hi' }, { 'x-edgeport-access-email': '' }), { accessOn: true, inbox: [] });
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  test('refuses cross-site requests', async () => {
    for (const headers of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }, { 'x-edgeport-panel': '' }] as Record<string, string>[]) {
      const result = await acceptPanelMessage(post({ text: 'hi' }, headers), { accessOn: true, inbox: [] });
      expect(result).toMatchObject({ ok: false, status: 403 });
    }
  });

  test('refuses non-JSON, empty and oversized messages', async () => {
    expect(await acceptPanelMessage(post({ text: 'hi' }, { 'content-type': 'text/plain' }), { accessOn: true, inbox: [] })).toMatchObject({ status: 415 });
    expect(await acceptPanelMessage(post({ text: '   ' }), { accessOn: true, inbox: [] })).toMatchObject({ status: 400 });
    expect(await acceptPanelMessage(post({ text: 'x'.repeat(1001) }), { accessOn: true, inbox: [] })).toMatchObject({ status: 413 });
  });

  test('rate-limits bursts', async () => {
    const now = Date.now();
    const inbox: InboxMessage[] = Array.from({ length: INBOX_RATE.count }, (_, i) => ({ id: String(i), text: 'x', from: 'me@example.com', at: new Date(now - 1000).toISOString() }));
    expect(await acceptPanelMessage(post({ text: 'hi' }), { accessOn: true, inbox, now })).toMatchObject({ status: 429 });
    expect((await acceptPanelMessage(post({ text: 'hi' }), { accessOn: true, inbox, now: now + INBOX_RATE.windowMs })).ok).toBe(true);
  });
});

test('cleanText strips control and bidi characters, keeps newlines', () => {
  expect(cleanText('a\u0007b\r\nc‮d​')).toBe('ab\ncd');
});

test('composeState explains why sending is off', () => {
  expect(composeState(false, null).enabled).toBe(false);
  expect(composeState(true, 'me@example.com')).toEqual({ enabled: true, from: 'me@example.com' });
});

test('takeUnread returns each message once', () => {
  const inbox: InboxMessage[] = [{ id: 'a', text: 'one', from: 'me', at: '2026-01-01T00:00:00Z' }];
  const first = takeUnread(inbox);
  expect(first.unread.map((m) => m.id)).toEqual(['a']);
  expect(takeUnread(first.inbox).unread).toEqual([]);
});
