# AGENTS.md

Instructions for AI coding agents. Part 1 sets edgeport up so a person can
open a project's dev server from any browser. Part 2 is for working on this
repository.

## Part 1: set up edgeport for a project

### What you need from the person

Ask once, up front, for whatever is missing. Never print or commit a secret.

| Item | Example | Used for |
| --- | --- | --- |
| Cloudflare account with a zone | `example.com` | where the Worker and hostname live |
| Preview hostname | `app-preview.example.com` | the URL they will open |
| A way to deploy the Worker | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` in the environment, or the person runs `wrangler deploy` | one-time deploy |
| `EDGEPORT_SECRET` | 32 random bytes, base64 | shared by the Worker and the agent |
| Dev server port | `4321` (Astro), `5173` (Vite), `3000` (Next.js) | what the agent exposes |

The API token needs **Workers Scripts: Edit** on the account and **Workers
Routes: Edit** on the zone. Without the second, deploy works but routes do not:
ask the person to add the route in the dashboard (Workers & Pages > edgeport >
Settings > Domains & Routes).

### Checklist

Do the steps in order and run each check before moving on.

1. **Is a Worker already deployed?** If the person already runs edgeport for
   another project, reuse it: skip to step 4 and only add a hostname.
   - Check: `curl -s -o /dev/null -w '%{http_code}' https://<existing-host>/`
     returns `502` (edge up, no agent) or `200` (an agent is connected).

2. **Deploy the Worker.**
   ```sh
   git clone https://github.com/bunizao/edgeport && cd edgeport
   bun install            # or npm install
   bunx wrangler deploy   # or npx wrangler deploy
   ```
   - Check: the output lists `env.EDGEPORT (Relay) Durable Object` and a
     `workers.dev` URL. `curl` on that URL returns `502` with the
     "No agent is connected" page.

3. **Set the secret.** Generate it where the person can store it (their
   password manager or the environment's secret settings). Do not echo it.
   ```sh
   openssl rand -base64 32 | bunx wrangler secret put EDGEPORT_SECRET
   ```
   If you cannot hand the value to the person safely, have them generate it
   and set it themselves in the dashboard (Settings > Variables and Secrets).
   - Check: `bunx wrangler secret list` shows `EDGEPORT_SECRET`.

4. **Route the hostname to the Worker.** Either a route
   (`<host>/*`, or a wildcard such as `*-preview.example.com/*`, with
   `zone_name`) in a local copy of `wrangler.jsonc` and deploy again, or a
   custom domain. The hostname needs a proxied DNS record; a route on an
   existing proxied record (for example an old tunnel CNAME) takes precedence
   over it, and removing the route restores the old behaviour.
   - Check: `curl -s -o /dev/null -w '%{http_code}' https://<host>/` returns
     `502` and the body says "No agent is connected".

5. **Optional: make it private with Cloudflare Access.** Ask the person.
   If yes: an Access application on the hostname, a Bypass application on
   `<host>/_edgeport/connect`, then set `EDGEPORT_ACCESS_TEAM_DOMAIN` and
   `EDGEPORT_ACCESS_AUD` on the Worker (README, "Cloudflare Access").
   - Check: `curl -s -o /dev/null -w '%{http_code}' https://<host>/` returns a
     redirect to `*.cloudflareaccess.com` (Access) and the `workers.dev` URL
     returns `403` (Worker check).

6. **Make the secret available where the agent runs**, as the environment
   variable `EDGEPORT_SECRET`: the cloud environment's secret settings, or a
   git-ignored `.env.local` locally. Never commit it.

7. **Start the dev server, then the agent.**
   ```sh
   npx @bunizao/edgeport <port> --edge https://<host>
   ```
   Add `--host-header localhost:<port>` when the dev server rejects unknown
   hosts (Vite's `server.allowedHosts`, Astro, webpack-dev-server). If the
   project already has a script for this, use it.
   - Check: the agent prints `edgeport: https://<host> -> http://127.0.0.1:<port>`.
   - Check: `curl -s -o /dev/null -w '%{http_code}' https://<host>/` now
     returns what the dev server returns locally (usually `200`).

8. **Verify hot reload** if the person cares about it: load the page in a
   headless browser, change a CSS file, and confirm the style updates without
   a full reload. Revert the change.

9. **Tell the person** the URL, how to start it again (the command or script
   from step 7), and where the secret lives.

### Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Agent logs `disconnected (1006)` right away, `curl` on the agent path returns `401` | Secret mismatch between the Worker and `EDGEPORT_SECRET` |
| `curl https://<host>/` hangs or returns Cloudflare 52x | Route missing or DNS record not proxied |
| Page loads but HMR keeps reconnecting | Dev server rejects the Host header: add `--host-header localhost:<port>` |
| `Invalid Host header` or 403 from the dev server | Same as above |
| Agent cannot connect behind a proxy | Check `HTTPS_PROXY` is set and the edge host is not in `NO_PROXY` |
| First load is slow | Expected once per page: later loads use learned preloads. Keep `EDGEPORT_FIRST_LOAD` unset |
| Agent gets a Cloudflare Access login page or 302 | Add the Bypass application for the path `/_edgeport/connect` |
| Browser gets the edgeport "Sign-in required" 403 | `EDGEPORT_ACCESS_AUD` does not match the Access application's AUD tag, or the hostname has no Access application |

### Rules

- Never print, log or commit `EDGEPORT_SECRET` or a Cloudflare token.
- Do not change a hostname that already serves something else without the
  person's go-ahead: say what will stop working.
- The preview is public unless the person puts Cloudflare Access in front of it.
  Say so when you hand over the URL.

## Part 2: working on this repository

- Bun is the package manager. Node >= 22 runs the published CLI.
- `src/worker.ts` (Worker + Durable Object) and `src/agent.ts` (agent) share
  `src/protocol.ts`. A wire change must bump `PROTOCOL_VERSION`.
- `src/access.ts` verifies Cloudflare Access JWTs; `test/access.test.ts` covers it.
- `src/first-load.ts` holds learned preloads, origin warming and the loading hint.
- Before a PR: `bun run check`, `bun run test`, `bun run test:e2e` (starts
  `wrangler dev` and a test origin), `bun run build`.
- Releases: bump `version` in `package.json`, then publish a GitHub release
  tagged `v<version>`; the Release workflow publishes to npm.
- Keep the README and this file in step with behaviour changes.
