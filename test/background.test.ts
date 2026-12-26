import { afterAll, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { down, findRunning, forgetRunning, noteRunning, stateFiles, tail, up } from '../src/background';

const dir = mkdtempSync(join(tmpdir(), 'edgeport-up-'));
const files = stateFiles(dir, join(dir, 'state'));
const port = 20_000 + Math.floor(Math.random() * 20_000);
const origin = `http://localhost:${port}`;
afterAll(async () => {
  await down(files);
  rmSync(dir, { recursive: true, force: true });
});

const serverFile = join(dir, 'server.mjs');
writeFileSync(serverFile, `import http from 'node:http';
http.createServer((request, response) => { response.statusCode = request.url === '/broken' ? 500 : 200; response.end('ok'); }).listen(${port});
console.log('noise'); console.log('noise'); console.log('listening');
// Slow to stop, like one with files to close.
process.on('SIGTERM', () => setTimeout(process.exit, 400));`);
// Stands in for the agent: says where it serves, then stays.
const agentFile = join(dir, 'agent.ts');
writeFileSync(agentFile, `import { noteRunning } from ${JSON.stringify(join(import.meta.dir, '../src/background.ts'))};
noteRunning(${JSON.stringify(files)}, { edge: 'https://app-dev.example.com', origin: ${JSON.stringify(origin)}, session: 'x' });
setInterval(() => {}, 1000);`);
const options = { files, origin, secret: 's', path: '/', agent: [process.execPath, agentFile], server: [process.execPath, serverFile], limitMs: 10_000 };

test('up starts the dev server and the agent, and says where', async () => {
  expect(await up({ ...options, path: '/blog' })).toEqual({ ok: true, url: 'https://app-dev.example.com/blog', status: 200, edge: 'https://app-dev.example.com' });
  expect(findRunning(files)?.edge).toBe('https://app-dev.example.com');
  expect(readFileSync(files.log, 'utf8')).toContain('listening');
});

test('a page that fails is a failure, with the log', async () => {
  const result = await up({ ...options, path: '/broken' });
  expect(result).toMatchObject({ ok: false, error: `${origin}/broken answers 500` });
  expect(result.ok ? '' : result.log).toBe('noise\nlistening');
});

test('down stops both, and waits until they are gone', async () => {
  expect(await down(files)).toBe(true);
  expect(await fetch(origin).then(() => 'answers', () => 'gone')).toBe('gone');
  expect(findRunning(files)).toBeUndefined();
  expect(await down(files)).toBe(false);
});

test('a dev server that dies ends the wait', async () => {
  const result = await up({ ...options, server: [process.execPath, '-e', 'console.error("port taken"); process.exit(3)'] });
  expect(result).toMatchObject({ ok: false, error: 'the dev server stopped with exit code 3' });
  expect(result.ok ? '' : result.log).toContain('port taken');
  await down(files);
});

test('a number that belongs to another process now is left alone', async () => {
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  writeFileSync(files.started, JSON.stringify([{ name: 'the agent', pid: other.pid, born: 'Thu Jan  1 00:00:00 1970' }]));
  writeFileSync(files.running, JSON.stringify({ pid: other.pid, born: 'Thu Jan  1 00:00:00 1970', edge: 'https://x.example.com', origin, session: 'x' }));
  expect(findRunning(files)).toBeUndefined();
  expect(await down(files)).toBe(false);
  await Bun.sleep(100);
  expect(other.exitCode ?? other.signalCode).toBeNull();
  other.kill();
});

test('an agent forgets only its own note', () => {
  noteRunning(files, { edge: 'https://a.example.com', origin, session: 'x' });
  expect(findRunning(files)?.pid).toBe(process.pid);
  forgetRunning(files);
  expect(existsSync(files.running)).toBe(false);
});

test('the log’s end comes without colours and repeats', () => {
  expect(tail('a\n\u001b[31mb\u001b[0m\nb\nb\n\nc\n', 2)).toBe('b\nc');
});
