// Test origin: plain, streaming, echo, cookies and a WebSocket echo.
export function startOrigin(port = 0) {
  return Bun.serve({
    port,
    hostname: '127.0.0.1',
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === '/ws') {
        if (url.searchParams.has('check-cookies') && req.headers.get('cookie') !== 'app=kept') {
          return new Response('unexpected WebSocket cookies', { status: 400 });
        }
        const protocol = req.headers.get('sec-websocket-protocol')?.split(',')[0]?.trim();
        if (server.upgrade(req, { headers: protocol ? { 'sec-websocket-protocol': protocol } : undefined })) return;
        return new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname === '/page') return new Response('<!doctype html><html><head><meta charset="utf-8"><title>Page</title></head><body>hi</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
      // Answers like Vite does to a host it does not know.
      if (url.pathname === '/picky') {
        if (req.headers.get('host')?.startsWith('localhost')) return new Response('welcome');
        return new Response('Blocked request. This host ("x") is not allowed.', { status: 403 });
      }
      if (url.pathname === '/private') return new Response('members only', { status: 403 });
      if (url.pathname === '/hello') {
        return Response.json({
          host: req.headers.get('host'), cfRay: req.headers.get('cf-ray'), xfh: req.headers.get('x-forwarded-host'), query: url.search,
          cookie: req.headers.get('cookie'), access: req.headers.get('cf-access-jwt-assertion'),
          accessClient: req.headers.get('cf-access-client-secret'), authorization: req.headers.get('authorization'),
        });
      }
      if (url.pathname === '/entry.js') return new Response('export {};', { headers: { 'content-type': 'text/javascript' } });
      if (url.pathname === '/cookies') {
        const h = new Headers();
        h.append('set-cookie', 'a=1; Path=/');
        h.append('set-cookie', 'b=2; Path=/');
        h.append('set-cookie', '__edgeport_pair=origin-value; Path=/');
        return new Response('ok', { headers: h });
      }
      if (url.pathname === '/echo') return new Response(req.body, { headers: { 'content-type': req.headers.get('content-type') ?? 'application/octet-stream' } });
      if (url.pathname === '/stream') {
        let n = 0;
        return new Response(new ReadableStream({
          async pull(c) {
            if (n === 3) return c.close();
            await Bun.sleep(300);
            c.enqueue(new TextEncoder().encode(`chunk${n++}@${Date.now()}\n`));
          },
        }));
      }
      if (url.pathname === '/big') return new Response(new Uint8Array(5 * 1024 * 1024).fill(7));
      if (url.pathname === '/redirect') return new Response(null, { status: 302, headers: { location: '/hello' } });
      if (url.pathname === '/empty') return new Response(null, { status: 204 });
      return new Response('not found', { status: 404 });
    },
    websocket: {
      message(ws, msg) { ws.send(typeof msg === 'string' ? `echo:${msg}` : msg); },
    },
  });
}
