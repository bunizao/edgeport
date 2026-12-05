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

> Setting this up with an AI coding agent? Point it at [AGENTS.md](AGENTS.md).
> Every command below is non-interactive, takes `--json` and exits `0` on
> success, so an agent can do the whole setup on its own.

## Setup

Three commands, run in your project folder:

```sh
export CLOUDFLARE_API_TOKEN=...                      # see "API token" below
npx @bunizao/edgeport setup --host dev.example.com   # deploy and configure everything
npx @bunizao/edgeport doctor                         # check every link
npx @bunizao/edgeport 4321                           # run next to your dev server
```

`setup` deploys the Worker, puts a fresh secret on it, enables `workers.dev`,
attaches the hostname (a Custom Domain, or a Worker route when the hostname
already has a DNS record), and writes `EDGEPORT_EDGE` and `EDGEPORT_SECRET`
to `.env.local`, adding it to `.gitignore`. It is idempotent: run it again
after an upgrade to deploy the matching Worker; it keeps your secret unless
you pass `--rotate-secret`. Add `--dry-run` to see what would change. The
secret is never printed.

The agent reads `EDGEPORT_*` from the environment, then `.env.local` and
`.env`. Pass `--host-header localhost:4321` if your dev server only accepts
its local host name (Vite's `server.allowedHosts`, for example). It
reconnects on its own with backoff; while no agent is connected the hostname
shows a small page that reloads itself every few seconds.

`doctor` walks the chain (config, hostname, secret, Worker version, Access,
dev server, agent) and prints a `fix:` line for the first broken link.

### API token

Create a token at [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens)
with these permissions. Set `CLOUDFLARE_ACCOUNT_ID` too if the token sees
more than one account.

| Permission | Scope | Needed for |
| --- | --- | --- |
| Workers Scripts: Edit | account | deploy the Worker, its secret, Custom Domains |
| Zone: Read | zone | find the zone of `--host` |
| Workers Routes: Edit | zone | Custom Domains and routes |
| DNS: Edit | zone | DNS records for routes; choosing route vs Custom Domain |
| Access: Apps and Policies: Edit | account | only with `--access` |
| Access: Organizations, Identity Providers, and Groups: Read | account | only with `--access` |

When a permission is missing, `setup` stops at that step and names it.

### Without the CLI

Prefer wrangler? `git clone` this repository, uncomment `routes` in
`wrangler.jsonc`, then `bunx wrangler deploy` and
`openssl rand -base64 32 | bunx wrangler secret put EDGEPORT_SECRET`, and run
the agent with `--edge https://<host>` and `EDGEPORT_SECRET` set.

## Several projects, one Worker

Each hostname gets its own Durable Object, so give every project its own
hostname and run `setup` once per project; they all share one Worker and one
secret:

```sh
npx @bunizao/edgeport setup --host blog-preview.example.com   # in the blog repo
npx @bunizao/edgeport setup --host app-preview.example.com    # in the app repo
```

Or set up a wildcard route once with `setup --host "*-preview.example.com"`;
each project's `setup --host <name>-preview.example.com` then only adds a DNS
record. Prefer one-level names such as `app-preview.example.com`:
Cloudflare's free certificate covers `*.example.com` but not
`*.preview.example.com`.

## Cloudflare Access

Previews are public by default. To make one private:

```sh
npx @bunizao/edgeport setup --host dev.example.com --access you@example.com,@yourcompany.com
```

This creates an Access application for the hostname that allows those
emails and email domains, a Bypass application for `/_edgeport/connect` (the
agent signs in with `EDGEPORT_SECRET` instead), and sets
`EDGEPORT_ACCESS_TEAM_DOMAIN` and `EDGEPORT_ACCESS_AUD` on the Worker. Run
`setup --no-access` to turn verification off again. To use your own Access
applications, set those two Worker variables yourself (several AUD tags:
comma-separated).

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
Run `setup --first-load off` (or set the Worker variable
`EDGEPORT_FIRST_LOAD=off`) to leave HTML untouched.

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
bun run build      # bundle the CLI and the Worker into dist/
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
