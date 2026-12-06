// First-load help for dev servers that serve one unbundled module per file
// (Vite and friends). Through a relay every module costs a round trip, and
// the browser only discovers the next level of imports after the previous
// level arrives, so a cold page load is a waterfall of round trips.
//
// Two things make it better:
// - Learned preloads: after a page loads, the edge remembers which module
//   scripts that page pulled in. On the next load of the same page it adds
//   <link rel="modulepreload"> for all of them to the HTML, so the browser
//   asks for them in parallel instead of level by level. Dev servers mark
//   source modules `no-cache`, so this speeds up every full reload, not only
//   the first one.
// - A loading hint: a thin progress bar and a small label that appear only
//   if the page takes longer than half a second, and fade out once it loads.

import { readCookie } from './pairing';
import { isOriginPath } from './protocol';

const LEARN_WINDOW_MS = 20_000;
const MAX_SESSIONS = 128;
const MAX_PAGES = 64;
const MAX_PRELOADS = 400;
const MAX_PATH_CHARS = 1_024;
const MAX_PAGE_CHARS = 12 * 1024;
const PRELOAD_KEY = 'preloads';
export const CLIENT_COOKIE = '__edgeport_client';

interface Session {
  page: string;
  until: number;
  urls: Set<string>;
  chars: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface LearnedPage {
  path: string;
  urls: string[];
}

export class PreloadLearner {
  private sessions = new Map<string, Session>();

  constructor(private readonly storage: DurableObjectStorage) {}

  /** Learn only from successful HTML and script responses. */
  observe(request: Request, url: URL, headers: Headers): string | undefined {
    if (request.method !== 'GET' || !safePath(url.pathname + url.search)) return undefined;
    const dest = request.headers.get('sec-fetch-dest');
    const contentType = headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    const rawClient = readCookie(request, CLIENT_COOKIE);
    const client = rawClient && /^[a-f0-9-]{36}$/.test(rawClient) ? rawClient : undefined;
    const now = Date.now();

    if (dest === 'document' && contentType === 'text/html') {
      this.flushExpired(now);
      const id = client ?? crypto.randomUUID();
      this.flush(id);
      if (this.sessions.size >= MAX_SESSIONS) this.flush(this.sessions.keys().next().value!);
      this.sessions.set(id, { page: url.pathname, until: now + LEARN_WINDOW_MS, urls: new Set(), chars: 0 });
      if (!client) return `${CLIENT_COOKIE}=${id}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${url.protocol === 'https:' ? '; Secure' : ''}`;
      return undefined;
    }

    if (!client || dest !== 'script' || !contentType || !/^(?:application|text)\/(?:javascript|ecmascript)$/.test(contentType)) return undefined;
    const session = this.sessions.get(client);
    if (!session) return undefined;
    if (now >= session.until) {
      this.flush(client);
      return undefined;
    }
    const path = url.pathname + url.search;
    if (url.searchParams.has('t') || session.urls.has(path) || session.urls.size >= MAX_PRELOADS || session.chars + path.length > MAX_PAGE_CHARS) return undefined;
    session.urls.add(path);
    session.chars += path.length;
    if (!session.timer) {
      session.timer = setTimeout(() => {
        session.timer = undefined;
        this.save(session);
      }, 2_000);
    }
    return undefined;
  }

  private save(session: Session): void {
    if (session.urls.size === 0) return;
    const page = { path: session.page, urls: [...session.urls] };
    void this.storage.transaction(async (txn) => {
      const pages = await txn.get<LearnedPage[]>(PRELOAD_KEY) ?? [];
      await txn.put(PRELOAD_KEY, [page, ...pages.filter(({ path }) => path !== page.path)].slice(0, MAX_PAGES));
    }).catch(() => {});
  }

  private flush(client: string): void {
    const session = this.sessions.get(client);
    if (!session) return;
    this.sessions.delete(client);
    if (session.timer) {
      clearTimeout(session.timer);
      this.save(session);
    }
  }

  private flushExpired(now: number): void {
    for (const [client, session] of this.sessions) {
      if (session.until <= now) this.flush(client);
    }
  }

  /** Warm recent pages and modules without scanning the old per-page keys. */
  async warmList(limit = 1_000): Promise<string[]> {
    const all = new Set<string>();
    const pages = await this.storage.get<LearnedPage[]>(PRELOAD_KEY).catch(() => undefined) ?? [];
    for (const { path, urls } of pages) {
      for (const target of [path, ...urls]) {
        if (safePath(target)) all.add(target);
        if (all.size >= limit) return [...all];
      }
    }
    return [...all];
  }

  async preloadsFor(url: URL): Promise<string[]> {
    const pages = await this.storage.get<LearnedPage[]>(PRELOAD_KEY).catch(() => undefined) ?? [];
    const paths = pages.find(({ path }) => path === url.pathname)?.urls ?? [];
    return paths.filter(safePath).map((path) => url.origin + path);
  }

  async discardLegacyPageBatch(): Promise<void> {
    const legacy = await this.storage.list({ prefix: 'preload:', limit: 32 });
    if (legacy.size) await this.storage.delete([...legacy.keys()]);
  }
}

function safePath(path: string): boolean {
  return path.length <= MAX_PATH_CHARS && isOriginPath(path);
}

export function isHtmlNavigation(request: Request, headers: Headers): boolean {
  return (
    request.method === 'GET' &&
    request.headers.get('sec-fetch-dest') === 'document' &&
    (headers.get('content-type') ?? '').toLowerCase().includes('text/html') &&
    !headers.has('content-encoding')
  );
}

export function enhanceHtml(body: ReadableStream<Uint8Array>, preloads: string[], options: { hint?: boolean; extra?: string } = { hint: true }): ReadableStream<Uint8Array> {
  const links = preloads.map((href) => `<link rel="modulepreload" href="${escapeAttr(href)}">`).join('');
  const html = links + (options.hint ? LOADING_HINT : '') + (options.extra ?? '');
  let inserted = false;
  // Right after <meta charset>, which must stay within the first 1024 bytes;
  // otherwise at the end of <head>.
  const response = new HTMLRewriter()
    .on('head meta[charset]', {
      element(meta) {
        if (inserted) return;
        inserted = true;
        meta.after(html, { html: true });
      },
    })
    .on('head', {
      element(head) {
        head.onEndTag((end) => {
          if (inserted) return;
          inserted = true;
          end.before(html, { html: true });
        });
      },
    })
    .transform(new Response(body));
  return response.body!;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// Kept dependency-free and small. Shows nothing for loads under 500 ms and
// respects prefers-reduced-motion. Removes itself after the load event.
const LOADING_HINT = `<script data-edgeport>(()=>{if(window.__edgeportHint)return;window.__edgeportHint=1;
var d=document,done=false,bar,pill,n=0,timer,still=matchMedia('(prefers-reduced-motion: reduce)').matches;
function count(){try{n=performance.getEntriesByType('resource').length}catch(e){}}
function paint(){count();if(!bar)return;bar.style.transform='scaleX('+(0.08+0.82*(1-Math.exp(-n/60)))+')';pill.textContent=n>1?'Loading over edgeport \\u00b7 '+n+' files':'Loading over edgeport\\u2026'}
function show(){if(done)return;var r=d.documentElement;
bar=d.createElement('div');pill=d.createElement('div');bar.setAttribute('aria-hidden','true');pill.setAttribute('role','status');
bar.style.cssText='position:fixed;inset:0 0 auto 0;height:2px;z-index:2147483647;background:#f6821f;transform-origin:0 50%;transform:scaleX(0);pointer-events:none;transition:'+(still?'opacity .2s':'transform .4s cubic-bezier(.2,.7,.2,1),opacity .4s ease');
pill.style.cssText='position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:2147483647;padding:6px 12px;border-radius:999px;font:500 12px/1.3 -apple-system,system-ui,sans-serif;font-variant-numeric:tabular-nums;color:#fff;background:rgba(20,20,20,.72);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);pointer-events:none;opacity:0;transition:opacity .3s ease;white-space:nowrap';
r.appendChild(bar);r.appendChild(pill);paint();requestAnimationFrame(function(){pill.style.opacity='1'});timer=setInterval(paint,150)}
var wait=setTimeout(show,500);
addEventListener('load',function(){done=true;clearTimeout(wait);clearInterval(timer);if(!bar)return;
bar.style.transform='scaleX(1)';setTimeout(function(){bar.style.opacity='0';pill.style.opacity='0';setTimeout(function(){bar.remove();pill.remove()},450)},250)});
})()</script>`;
