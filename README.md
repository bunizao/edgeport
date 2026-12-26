# edgeport

[![CI](https://github.com/bunizao/edgeport/actions/workflows/ci.yml/badge.svg)](https://github.com/bunizao/edgeport/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@bunizao/edgeport?logo=npm&color=cb3837)](https://www.npmjs.com/package/@bunizao/edgeport)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)](package.json)
[![Bun](https://img.shields.io/badge/bun-supported-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)

Open your local dev server at your own Cloudflare hostname, with hot reload,
from any device. Works where tunnels don't: behind HTTPS proxies, in cloud dev
containers and AI agents' sandboxes. All it needs is one outbound `wss://`.

## Quick start

1. [Create a Cloudflare API token](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access_acct%22%2C%22type%22%3A%22read%22%7D%5D&accountId=%2A&zoneId=all&name=edgeport) (permissions are pre-filled), then
   `export CLOUDFLARE_API_TOKEN=...`
2. In your project:

   ```sh
   npx @bunizao/edgeport setup --host dev.example.com
   npx @bunizao/edgeport 4321      # your dev server's port
   ```

Open `https://dev.example.com`. `setup` deploys the Worker, attaches the
hostname and saves `EDGEPORT_EDGE` and `EDGEPORT_SECRET` to a git-ignored
`.env.local`. To add a project to a shared Worker, supply its existing
`EDGEPORT_SECRET` in the environment. Use `--name` for a Worker with its own
secret. Run `doctor` after starting the agent.

Keep the edge URL and secret together in one dotenv file or set both in the
environment. With only the secret in the environment, pass a trusted `--edge`.
For Bun source runs, use `bun --no-env-file src/cli.ts` so edgeport reads the
dotenv file itself.

### Or let your agent do it

Paste this into Claude Code, Codex, Cursor or similar:

```text
Set up edgeport (https://github.com/bunizao/edgeport) so I can open this
project's dev server at <host>. Read its AGENTS.md and follow it.
CLOUDFLARE_API_TOKEN is in the environment.
```

## Commands

```text
edgeport setup --host <host>   deploy and configure (add --dry-run to preview)
edgeport doctor                check every link, print a fix for the broken one
edgeport up <port> [-- <cmd>]  start agent (and dev server) in the background, print the URL
edgeport down                  stop them
edgeport <port|url>            run the agent in the foreground
edgeport say "<message>"       show a message in the preview panel
edgeport inbox [--wait 20]     read messages sent from the panel
edgeport pair                  new one-time link to message the agent from a browser
```

| Option | |
| --- | --- |
| `--access you@x.com,@x.com` | private: Cloudflare Access sign-in for these emails or domains (`--no-access` to undo) |
| `--host "*-dev.example.com"` | wildcard: every agent serves `<branch>-dev.example.com` on its own (last segment of the git branch), so parallel branches and sessions each get a URL with no further setup (`--label` picks another name). Keep the `*` in a name one level below your domain, which the free certificate covers |
| `--route` | send an existing DNS hostname's traffic to the Worker |
| `--host-header localhost:4321` | the `Host` your dev server hears. Without it that is the preview's hostname, or `localhost` once the dev server refuses that (Vite and Astro do) |
| `--path /blog` | `up`: the page to wait for and print |
| `--fallback https://...` | link the offline page to another build, e.g. the branch's last deploy |
| `--new-session` | forget browsers paired with earlier runs (a restarted agent keeps them by default) |
| `--json` | machine-readable output; exit code 0 ok, 1 failed |

Each hostname gets its own relay, so one Worker serves all your projects.
`edgeport <command> --help` lists the rest.

## How it works

```mermaid
flowchart LR
    B["Browser<br/>(any device)"] -- "HTTPS / WSS" --> W["edgeport Worker<br/>dev.example.com"]
    W --> D[("Durable Object<br/>one per hostname")]
    A["edgeport agent"] -- "one outbound wss://<br/>(HTTPS_PROXY ok)" --> D
    A -- "HTTP / WS" --> O["Your dev server<br/>localhost:4321"]
```

Requests are multiplexed over the agent's socket: streaming bodies both ways,
browser WebSockets (HMR) bridged to the configured origin, application cookies
and redirects preserved. Your dev server sees the public `Host` (or
`--host-header`) and forwarding headers. Edgeport keeps pairing cookies and
Cloudflare Access credentials at the edge.

- **Access:** with `--access`, the Worker verifies the Access JWT against the
  preview hostname's audience. The verified identity arrives as
  `X-Edgeport-Access-Email` and `X-Edgeport-Access-Sub`.
- **Preview panel:** a small pill in the corner of every previewed page shows
  the branch, last commit, pull request and CI checks (the agent reads them
  with `git` and `gh`), plus messages sent with `edgeport say`. The tab title
  gets a `[branch]` prefix and the favicon a coloured dot, so several previews
  are easy to tell apart. Without `--access`, anyone with the URL can see the
  panel and its status. Opening a one-time pairing link grants one browser
  permission to message the running agent and view its own sent messages.
  The agent saves its session under `~/.local/state/edgeport` (one per
  checkout, edge and name), so a restarted agent keeps its pairings,
  messages and wildcard hostname. `--new-session` clears them. Pair only on
  previews whose scripts you trust.
  `setup --panel off` disables both the panel and its API.
- **Messaging the agent:** each message carries the page and window size; the
  target button attaches an element you click on the page, and page errors
  (uncaught, rejected promises, `console.error`) can be attached in one click.
  The QR button opens the page on a phone, already paired. `Alt+.` opens and
  closes the panel; drag the pill to any corner and it stays there.
- **Cheap on Cloudflare:** frames that leave the agent within a few milliseconds
  share one message, so a page of a hundred modules takes tens of messages, not
  hundreds. The panel's status is sent only when it changes.
- **Made for coding agents:** `up` returns once the page answers, prints two
  lines, and starts only what is missing when run again. The other commands find
  the running preview by themselves.
- **First loads:** the edge learns each page's modules and adds
  `modulepreload` links next time, warms a restarted dev server, and shows a
  small loading hint on slow loads. Learning is limited to recent pages and
  successful JavaScript responses. `setup --first-load off` disables it.
- **When the dev server is down:** the preview waits for it and opens by itself
  once it answers, so the order you start things in does not matter.
- **One agent per hostname:** the newest wins. An older one moves to a free name
  on a wildcard, and stops otherwise.
- **When the agent is down:** the preview shows a "paused" page with when
  it was last live and the last commit, and reloads by itself once the agent
  is back. `--fallback <url>` adds a link to another build, such as the
  branch's latest deploy. An agent whose machine went to sleep without
  closing its socket counts as gone after about a minute.
- **Limits:** for development, not production traffic. Request bodies are
  capped by your Workers plan.

## Develop

```sh
bun install
bun run check && bun run test && bun run test:e2e && bun run build
```

Update the Worker with `setup` before starting a newer CLI. Run `doctor` once
the agent connects.

Release: bump `version` in `package.json`, merge, publish a GitHub release
`v<version>`; CI publishes to npm. Wire format: [`src/protocol.ts`](src/protocol.ts).

## License

MIT
