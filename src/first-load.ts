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

const LEARN_WINDOW_MS = 20_000;
const MAX_PRELOADS = 400;
const STORAGE_PREFIX = 'preload:';

interface Session {
  page: string;
  until: number;
  urls: Set<string>;
}

export class PreloadLearner {
  private sessions = new Map<string, Session>();
  private cache = new Map<string, string[]>();

  constructor(private readonly storage: DurableObjectStorage) {}

  /**
   * Called for every relayed request. For a page navigation without a client
   * cookie it returns a Set-Cookie value to add to the response: requests from
   * one browser can arrive from several IPs, so the cookie ties them together.
   */
  observe(request: Request, url: URL): string | undefined {
    const dest = request.headers.get('sec-fetch-dest');
    let client = readCookie(request, CLIENT_COOKIE);
    let setCookie: string | undefined;
    if (!client && dest === 'document') {
      client = crypto.randomUUID();
      setCookie = `${CLIENT_COOKIE}=${client}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${url.protocol === 'https:' ? '; Secure' : ''}`;
    }
    if (!client) return undefined;
    const now = Date.now();
    if (request.method !== 'GET') return setCookie;

    if (dest === 'document') {
      this.flush(client);
      this.sessions.set(client, { page: pageKey(url), until: now + LEARN_WINDOW_MS, urls: new Set() });
      return setCookie;
    }
    if (dest !== 'script') return undefined;
    const session = this.sessions.get(client);
    if (!session) return undefined;
    if (now > session.until) {
      this.flush(client);
      return undefined;
    }
    // Skip HMR-stamped URLs: they change on every edit.
    if (url.searchParams.has('t')) return undefined;
    if (session.urls.size < MAX_PRELOADS) {
      session.urls.add(url.pathname + url.search);
      // Persist as it grows, so a page that is never left still teaches.
      this.scheduleFlush(client);
    }
    return undefined;
  }

  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  private scheduleFlush(client: string): void {
    clearTimeout(this.timers.get(client) ?? null);
    this.timers.set(
      client,
      setTimeout(() => {
        this.timers.delete(client);
        const session = this.sessions.get(client);
        if (session) this.save(session);
      }, 2_000),
    );
  }

  private save(session: Session): void {
    if (session.urls.size === 0) return;
    const urls = [...session.urls];
    this.cache.set(session.page, urls);
    void this.storage.put(STORAGE_PREFIX + session.page, urls).catch(() => {});
  }

  private flush(client: string): void {
    const session = this.sessions.get(client);
    if (!session) return;
    this.sessions.delete(client);
    clearTimeout(this.timers.get(client) ?? null);
    this.timers.delete(client);
    this.save(session);
  }

  /** Every learned page and its modules, for warming a freshly connected origin. */
  async warmList(limit = 1_000): Promise<string[]> {
    const all = new Set<string>();
    const stored = await this.storage.list<string[]>({ prefix: STORAGE_PREFIX }).catch(() => new Map<string, string[]>());
    for (const [key, urls] of stored) {
      all.add(key.slice(STORAGE_PREFIX.length));
      for (const url of urls) all.add(url);
      if (all.size >= limit) break;
    }
    return [...all].slice(0, limit);
  }

  async preloadsFor(url: URL): Promise<string[]> {
    const key = pageKey(url);
    const cached = this.cache.get(key);
    if (cached) return cached;
    const stored = (await this.storage.get<string[]>(STORAGE_PREFIX + key).catch(() => undefined)) ?? [];
    this.cache.set(key, stored);
    return stored;
  }
}

const CLIENT_COOKIE = '__edgeport_client';

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=') || undefined;
  }
  return undefined;
}

function pageKey(url: URL): string {
  return url.pathname;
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
