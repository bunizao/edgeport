# edgeport

[![CI](https://github.com/bunizao/edgeport/actions/workflows/ci.yml/badge.svg)](https://github.com/bunizao/edgeport/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@bunizao/edgeport?logo=npm&color=cb3837)](https://www.npmjs.com/package/@bunizao/edgeport)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)](package.json)
[![Bun](https://img.shields.io/badge/bun-supported-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bunizao/edgeport)

Expose a local dev server at **your own Cloudflare hostname** over a single
outbound WebSocket. Hot reload works, and so does everything else your
browser does: streaming responses, cookies, redirects, and WebSockets such as
Vite HMR.

```
browser ──https──▶ dev.example.com ──▶ edgeport Worker + Durable Object
                                              ▲
                                              │ one outbound wss:// (HTTPS_PROXY ok)
                                              │
                                  edgeport agent ──▶ localhost:4321 (your dev server)
```

## Why

Tunnel daemons such as `cloudflared` dial their own edge ports with their own
TLS, so they fail in sandboxes and cloud dev containers whose only way out is
an HTTPS proxy. edgeport only needs one ordinary `wss://` connection to a
Worker you own, so it runs anywhere that can open a web page, and the preview
URL stays the same every time.

## Setup

1. Deploy the Worker (once):

   ```sh
   git clone https://github.com/bunizao/edgeport && cd edgeport
   bun install
   # Optional: serve it on your own hostname: uncomment "routes" in wrangler.jsonc.
   bunx wrangler deploy
   openssl rand -base64 32 | bunx wrangler secret put EDGEPORT_SECRET
   ```

   One Worker can serve several hostnames; each gets its own Durable Object.
   To keep the preview private, put a Cloudflare Access application in front
   of the hostname, and add a bypass policy for the path `/_edgeport/connect`
   (the agent authenticates there with the secret instead).

2. Run the agent next to your dev server:

   ```sh
   export EDGEPORT_SECRET=...   # the same secret
   npx @bunizao/edgeport 4321 --edge https://dev.example.com
   ```

   Pass `--host-header localhost:4321` if your dev server only accepts its
   local host name (Vite's `server.allowedHosts`, for example).

The agent reconnects on its own with backoff. While no agent is connected the
hostname shows a small page that reloads itself every few seconds.

## What reaches your dev server

- Method, path, query, headers and body, streamed in both directions.
- `Host` is the edge hostname, or `--host-header` when given.
  `X-Forwarded-Host` and `X-Forwarded-Proto` carry the public values.
- Cloudflare's request headers (`cf-connecting-ip`, `cf-ray`, ...) are kept,
  so code that checks them behaves as it would behind a Cloudflare Tunnel.
- WebSocket upgrades are bridged frame by frame, with the negotiated
  subprotocol.

## Faster first loads

Dev servers such as Vite serve one module per file, and the browser finds
each level of imports only after the previous level arrives. Through any
relay that is a waterfall of round trips. edgeport helps in three ways:

- **Learned preloads.** The edge remembers which module scripts each page
  pulled in, and on the next load adds `<link rel="modulepreload">` for all
  of them, so the browser fetches them in parallel. Source modules are
  `no-cache` in dev, so this speeds up every full reload.
- **Warm origin.** When the agent connects, the edge sends it the learned
  list and the agent fetches each path once locally, so a freshly restarted
  dev server has transformed everything before the first browser asks.
- **Loading hint.** A thin progress bar and a small "Loading over edgeport ·
  N files" label appear if a page takes longer than half a second, and fade
  out on load.

The edge sets a `__edgeport_client` cookie to group one browser's requests.
Set the Worker variable `EDGEPORT_FIRST_LOAD=off` to leave HTML untouched.

## Limits

- Meant for development previews, not production traffic. Every request
  passes through one Durable Object and one WebSocket.
- Cloudflare may compress responses on the way out, which can batch very
  small streamed chunks, exactly as it does for a tunnel.
- Request bodies are capped by your Workers plan's request size limit.

## Develop

```sh
bun install
bun run check      # type-check the Worker and the agent
bun run test       # unit tests
bun run test:e2e   # starts wrangler dev and a test origin, then exercises the relay
bun run build      # bundle the CLI into dist/
```

## Release

Bump `version` in `package.json`, merge, then publish a GitHub release tagged
`v<version>`. The Release workflow builds, tests and publishes to npm with
provenance through npm trusted publishing.

## Protocol

Every frame on the agent socket is binary: one type byte, a 32-bit stream id,
then the payload. See [`src/protocol.ts`](src/protocol.ts).

## License

MIT
