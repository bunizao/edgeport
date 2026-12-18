import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSession, sessionFile } from '../src/session';

describe('saved agent session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'edgeport-session-'));
  const file = sessionFile({ cwd: '/work/app', edge: 'https://*-dev.example.com', label: 'main' }, join(dir, 'state'));

  test('a second run resumes the first run’s session', () => {
    const first = loadSession(file);
    const second = loadSession(file);
    expect(first.kept).toBe(false);
    expect(second).toEqual({ session: first.session, kept: true });
    expect(readFileSync(file, 'utf8').trim()).toBe(first.session);
  });

  test('--new-session replaces it', () => {
    const before = loadSession(file).session;
    const fresh = loadSession(file, true);
    expect(fresh.kept).toBe(false);
    expect(fresh.session).not.toBe(before);
    expect(loadSession(file).session).toBe(fresh.session);
  });

  test('a damaged file starts over', () => {
    writeFileSync(file, 'not a session');
    expect(loadSession(file).kept).toBe(false);
  });

  test('checkouts, edges and names get their own sessions', () => {
    const other = sessionFile({ cwd: '/work/app', edge: 'https://*-dev.example.com', label: 'feature' }, join(dir, 'state'));
    expect(other).not.toBe(file);
    rmSync(dir, { recursive: true, force: true });
  });
});
