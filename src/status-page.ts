// The page edgeport shows in place of a preview that is not there. It asks
// quietly and reloads only once the answer no longer carries `waitWhile`.

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function statusPage(page: { title: string; heading: string; body: string; waitWhile: string; everyMs: number }): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(page.title)}</title><meta name="color-scheme" content="light dark">` +
    '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;padding:1.5rem;box-sizing:border-box}' +
    'main{max-width:30rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.5rem 0;color:color-mix(in srgb,currentColor 70%,transparent)}' +
    'code{font-size:.9em}.go{display:inline-block;margin-top:.75rem;padding:.55rem .95rem;border-radius:.6rem;background:CanvasText;color:Canvas;text-decoration:none;font-weight:500}' +
    '.note{font-size:.875rem}.wait{font-size:.875rem;margin-top:1.5rem}</style></head>' +
    `<body><main><h1>${escapeHtml(page.heading)}</h1>${page.body}</main>` +
    `<script>setInterval(()=>fetch(location.href,{method:"HEAD",cache:"no-store"}).then(r=>{if(r.headers.get("${page.waitWhile}")!=="1")location.reload()},()=>{}),${page.everyMs})</script></body></html>`
  );
}
