# edgeport

[![CI](https://github.com/bunizao/edgeport/actions/workflows/ci.yml/badge.svg)](https://github.com/bunizao/edgeport/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@bunizao/edgeport?logo=npm&color=cb3837)](https://www.npmjs.com/package/@bunizao/edgeport)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)](package.json)
[![Bun](https://img.shields.io/badge/bun-supported-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bunizao/edgeport)

## The problem it solves

You want to open your dev server on a phone, a tablet or a colleague's laptop,
with hot reload, at a URL that never changes. The usual answer is a tunnel
daemon such as `cloudflared` or `ngrok`. Those dial their own edge ports with
their own TLS, so they fail wherever the only way out is an HTTPS proxy:
cloud dev containers, CI sandboxes, AI coding agents' workspaces, locked-down
corporate networks.

edgeport needs nothing but one ordinary outbound `wss://` connection to a
Cloudflare Worker you own. If the machine can open a web page, it can share
its dev server, and the preview keeps your own hostname every time.

- **Your own hostname**, such as `dev.example.com`, on your own Cloudflare account.
- **Everything a browser does works**: hot reload over WebSockets (Vite HMR),
  streaming responses, cookies, redirects, uploads.
- **Works behind HTTPS proxies**: honours `HTTPS_PROXY` and `NO_PROXY`.
- **One Worker for all your projects**: each hostname gets its own relay.
- **Private when you want it**: verifies Cloudflare Access tokens at the edge.
- **Fast first loads** for unbundled dev servers, with a loading hint.

## How it works

```mermaid
flowchart LR
    B["Browser<br/>(any device)"] -- "HTTPS / WSS" --> W["edgeport Worker<br/>dev.example.com"]
    W --> D[("Durable Object<br/>one per hostname")]
    A["edgeport agent"] -- "one outbound wss://<br/>(HTTPS_PROXY ok)" --> D
    A -- "HTTP / WS" --> O["Your dev server<br/>localhost:4321"]
```

The agent runs next to your dev server and dials the Worker. Every request to
the hostname is multiplexed over that one socket: HTTP with streaming bodies
in both directions, and browser WebSockets bridged frame by frame.

> Setting this up with an AI coding agent? Point it at [AGENTS.md](AGENTS.md):
> a step-by-step checklist with the checks to run after each step.

## Setup

1. Deploy the Worker (once):

   ```sh
   git clone https://github.com/bunizao/edgeport && cd edgeport
   bun install
   # Optional: serve it on your own hostname: uncomment "routes" in wrangler.jsonc.
   bunx wrangler deploy
   openssl rand -base64 32 | bunx wrangler secret put EDGEPORT_SECRET
   ```

   To keep the preview private, see [Cloudflare Access](#cloudflare-access).

2. Run the agent next to your dev server:

   ```sh
   export EDGEPORT_SECRET=...   # the same secret
   npx @bunizao/edgeport 4321 --edge https://dev.example.com
   ```

   Pass `--host-header localhost:4321` if your dev server only accepts its
   local host name (Vite's `server.allowedHosts`, for example).

The agent reconnects on its own with backoff. While no agent is connected the
hostname shows a small page that reloads itself every few seconds.

## Several projects, one Worker

Each hostname gets its own Durable Object, so give every project its own
hostname and point them all at the same Worker. With one wildcard route,
adding a project is a single DNS record:

```jsonc
// wrangler.jsonc
"routes": [{ "pattern": "*-preview.example.com/*", "zone_name": "example.com" }]
```

```sh
npx @bunizao/edgeport 4321 --edge https://blog-preview.example.com
npx @bunizao/edgeport 5173 --edge https://app-preview.example.com
```

Create a proxied DNS record (orange cloud) for each name, for example an
`AAAA` record pointing at `100::`. Prefer one-level names such as
`app-preview.example.com`: Cloudflare's free certificate covers
`*.example.com` but not `*.preview.example.com`. All hostnames share one
`EDGEPORT_SECRET`.

## Cloudflare Access

Previews are public by default. To make one private:

1. In Zero Trust, add a self-hosted Access application for the hostname
   (or `*-preview.example.com`) with the policy you want, and copy its
   **Audience (AUD) tag**.
2. Add a second application for the path `/_edgeport/connect` on the same
   hostname with a **Bypass** policy. The agent signs in there with
   `EDGEPORT_SECRET` instead.
3. Tell the Worker to verify Access tokens too:

   ```sh
   bunx wrangler secret put EDGEPORT_ACCESS_TEAM_DOMAIN   # myteam.cloudflareaccess.com
   bunx wrangler secret put EDGEPORT_ACCESS_AUD           # the AUD tag; several: comma-separated
   ```

   (Plain variables in `wrangler.jsonc` work too; neither value is secret.)

With both set, the Worker checks the Access JWT (signature against your
team's keys, audience, issuer and expiry) on every request except the agent
endpoint, and answers 403 without a valid one. That keeps the preview closed
where Access does not sit in front of it, such as the `workers.dev` URL.
The verified identity reaches your dev server as `X-Edgeport-Access-Email`
(or `X-Edgeport-Access-Common-Name` for service tokens) and
`X-Edgeport-Access-Sub`; the edge drops these headers when a client sends them.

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
