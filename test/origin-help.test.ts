import { describe, expect, test } from 'bun:test';
import { HOST_REFUSED, errorText, explainRefusal, waitingPage } from '../src/origin-help';

const edge = { 'x-edgeport': '0.4.0' };

describe('when something in between does not work', () => {
  test('names why the edge refuses an agent', () => {
    expect(explainRefusal(new Response('', { status: 401, headers: edge }), 'dev.example.com')).toContain('EDGEPORT_SECRET');
    expect(explainRefusal(new Response('', { status: 302 }), 'dev.example.com')).toContain('--access');
    expect(explainRefusal(new Response('', { status: 404 }), 'dev.example.com')).toContain('not from edgeport');
    expect(explainRefusal(new Response('{}', { headers: edge }), 'dev.example.com')).toBeUndefined();
  });

  test('knows how dev servers refuse a host', () => {
    expect(HOST_REFUSED.test('Blocked request. This host ("dev.example.com") is not allowed.')).toBe(true);
    expect(HOST_REFUSED.test('Invalid Host header')).toBe(true);
    expect(HOST_REFUSED.test('Forbidden')).toBe(false);
  });

  test('reads an error without a message', () => {
    expect(errorText(Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }))).toBe('ECONNREFUSED');
  });

  test('escapes what it shows', () => {
    expect(waitingPage('<b>', 'localhost:4321')).not.toContain('<b>');
  });
});
